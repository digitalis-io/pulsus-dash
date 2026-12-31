/** `unit:prom-browse-api`: how the stub pairs two metrics, by the server's rules (T07-037). */
import { describe, expect, it } from 'vitest';
import type { PromMatcher } from '../promBrowse';
import { pairingOf, type Labels } from './promJoins';

const series = (n: number, of: (i: number) => Record<string, string>): Labels[] =>
  Array.from({ length: n }, (_, i) => of(i));
const left = series(6, (i) => ({ p: `p${String(i)}`, q: 'q', own: String(i % 2), j: 'mine' }));
const right = series(5, (i) => ({
  p: `p${String(i)}`,
  q: 'q',
  n: `n${String(i % 2)}`,
  j: 'other',
}));
const NONE: readonly PromMatcher[] = [];
const pair = (l: Labels[], r: Labels[], on?: readonly string[], under = NONE, of = NONE) =>
  pairingOf('info', { all: l, under }, { all: r, under: of }, on);

describe('unit:prom-browse-api joins of the stub', () => {
  it('pairs by the labels that both have with a value in common', () => {
    expect(pair(left, right)).toMatchObject({
      metric: 'info',
      on: ['p', 'q'],
      differ: ['j'],
      brings: ['j', 'n'],
      clash: [],
      left: 6,
      paired: 5,
      many: 'none',
    });
  });
  it('takes the labels that it is told', () => {
    expect(pair(left, right, ['q'])).toMatchObject({
      on: ['q'],
      brings: ['j'],
      paired: 6,
      many: 'both',
    });
    expect(pair(left, right, ['p', 'q', 'own'])).toMatchObject({ paired: 0, brings: [] });
    expect(pair(left, right, [])).toMatchObject({ on: [], paired: 6 });
  });
  it('knows what would clash among those without a partner, and what helps', () => {
    const more = [...right, { p: 'gone', q: 'q', n: 'a' }, { p: 'gone', q: 'q', n: 'b' }];
    expect(pair(left, more)).toMatchObject({ clash: ['n'], brings: ['j'], many: 'right' });
    const under = [{ label: 'p', op: '=~', value: 'p.' }] as const;
    expect(pair(left, more, undefined, NONE, under)).toMatchObject({
      clash: [],
      brings: ['j', 'n'],
    });
  });
});
