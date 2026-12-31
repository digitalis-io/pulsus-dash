// unit:explore-params, what only the PromQL page asks for: several queries, an earlier time and a limit (IA-022, SRF-030).
import { describe, expect, it } from 'vitest';
import type { SearchParamPair } from './contextSearch';
import { normalisedExploreSearch } from './exploreParams';
import { agoMs, readPromAsks, writePromAsks, type PromAsks, type PromQuery } from './promParams';

const pairs = (search: string): SearchParamPair[] => [...new URLSearchParams(search)];
const read = (search: string) => readPromAsks(pairs(search));
const written = (a: PromAsks, rest = '') =>
  new URLSearchParams(writePromAsks(pairs(rest), a).map(([k, v]) => [k, v])).toString();
const ENV = { nowMs: Date.UTC(2026, 10, 19, 12), timeZone: 'UTC' };

const q = (letter: string, text: string, more: Partial<PromQuery> = {}): PromQuery => ({
  letter,
  text,
  raw: false,
  hidden: false,
  ...more,
});

describe('unit:explore-params of the PromQL page', () => {
  it('one query is what it always was', () => {
    expect(read('q=up')).toEqual({ queries: [q('A', 'up')], cmp: null, line: null });
    expect(read('')).toEqual({ queries: [q('A', '')], cmp: null, line: null });
    expect(read('q=a_total&rate=off').queries).toEqual([q('A', 'a_total', { raw: true })]);
    expect(written(read('q=a_total&rate=off'), 'f=x%3D1&vis=bars')).toBe(
      'f=x%3D1&q=a_total&rate=off&vis=bars',
    );
    expect(written(read(''))).toBe('');
  });

  it('several, in their order, with what belongs to each', () => {
    const search = 'cmp=1d&hide=B&line=90&q=b&q=a_total&q=c_total&rateOff=C';
    const a = read(search);
    expect(a).toEqual({
      queries: [q('A', 'b'), q('B', 'a_total', { hidden: true }), q('C', 'c_total', { raw: true })],
      cmp: '1d',
      line: 90,
    });
    expect(written(a)).toBe(search);
  });

  it('the letters stay when one between them went; those that can’t be are the first ones', () => {
    const search = 'hide=D&letters=BD&q=x&q=y&rate=off&rateOff=D';
    expect(read(search).queries).toEqual([
      q('B', 'x', { raw: true }),
      q('D', 'y', { raw: true, hidden: true }),
    ]);
    expect(written(read(search))).toBe(search);
    for (const letters of ['DB', 'B', 'BDE', 'BB', 'xy'])
      expect(read(`letters=${letters}&q=x&q=y`).queries.map((x) => x.letter)).toEqual(['A', 'B']);
  });

  it('no more than six; one of several can have nothing yet', () => {
    const texts = (search: string) => read(search).queries.map((x) => x.text);
    expect(texts('q=1&q=2&q=3&q=4&q=5&q=6&q=7').join('')).toBe('123456');
    expect(texts('q=up&q=')).toEqual(['up', '']);
    expect(written(read('q=up&q='))).toBe('q=up&q=');
    expect(normalisedExploreSearch('?from=now-1h&to=now&refresh=off&q=up&q=', ENV)).toBeNull();
  });

  it('takes no time or number that is none', () => {
    for (const cmp of ['yesterday', '-1d', '0d', '1', '99y', ''])
      expect(read(`q=up&cmp=${cmp}`).cmp).toBeNull();
    for (const line of ['high', 'Infinity', 'NaN', '', '+'])
      expect(read(`q=up&line=${line}`).line).toBeNull();
    expect(read('q=up&line=-1.5e3').line).toBe(-1500);
    expect([agoMs('1h30m'), agoMs('7d')]).toEqual([5_400_000, 604_800_000]);
  });

  it('the address of a link keeps them all', () => {
    const search = '?from=now-1h&to=now&refresh=off&cmp=1d&line=90&q=a&q=b&rateOff=B';
    expect(normalisedExploreSearch(search, ENV)).toBeNull();
  });
});
