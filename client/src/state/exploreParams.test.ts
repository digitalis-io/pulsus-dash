import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPLORE,
  normalisedExploreSearch,
  readExploreParams,
  writeExploreParams,
} from './exploreParams';

const ENV = { nowMs: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };

describe('unit:explore-params', () => {
  it('vis=barchart is valid (#173 Part 3b)', () => {
    expect(readExploreParams([['vis', 'barchart']]).vis).toBe('barchart');
    expect(
      writeExploreParams([], { q: 'up', vis: 'barchart', rate: 'auto', rank: 'mean' }),
    ).toEqual([
      ['q', 'up'],
      ['vis', 'barchart'],
    ]);
  });

  it('reads q, vis and rate', () => {
    expect(readExploreParams([['q', 'up']])).toEqual({
      q: 'up',
      vis: 'auto',
      rate: 'auto',
      rank: 'mean',
    });
    expect(
      readExploreParams([
        ['q', 'up'],
        ['q', 'x'],
      ]).q,
    ).toBe('up');
    expect(
      readExploreParams([
        ['vis', 'radar'],
        ['vis', 'bars'],
      ]).vis,
    ).toBe('bars');
    expect(readExploreParams([['rate', 'on']]).rate).toBe('auto');
    expect(readExploreParams([['rate', 'off']]).rate).toBe('off');
    expect(readExploreParams([['q', '']]).q).toBe('');
  });

  it('writes the non-default keys, sorted with the rest', () => {
    expect(
      writeExploreParams(
        [
          ['a', '1'],
          ['zz', '2'],
        ],
        { q: 'sum(up)', vis: 'bars', rate: 'off', rank: 'mean' },
      ),
    ).toEqual([
      ['a', '1'],
      ['q', 'sum(up)'],
      ['rate', 'off'],
      ['vis', 'bars'],
      ['zz', '2'],
    ]);
    expect(
      writeExploreParams(
        [
          ['q', 'x'],
          ['vis', 'line'],
        ],
        DEFAULT_EXPLORE,
      ),
    ).toEqual([]);
  });

  it('normalises to the canonical search', () => {
    expect(normalisedExploreSearch('?from=now-1h&to=now&refresh=off&vis=radar&q=up&q=x', ENV)).toBe(
      '?from=now-1h&to=now&refresh=off&q=up&q=x',
    );
    expect(normalisedExploreSearch('?from=now-1h&to=now&refresh=off&q=a+b', ENV)).toBeNull();
    expect(
      normalisedExploreSearch('?from=now-1h&to=now&refresh=off&q=up&rate=off&vis=stat', ENV),
    ).toBeNull();
  });
});

// exploreParams rank (#543, SRF-079): the stable top-k statistic; mean is the default and omitted.
describe('exploreParams rank', () => {
  it('rank=step round-trips, mean is omitted, an unknown value reads as mean', () => {
    const p = readExploreParams([
      ['q', 'topk(10, x)'],
      ['rank', 'step'],
    ]);
    expect(p.rank).toBe('step');
    expect(writeExploreParams([], p)).toEqual([
      ['q', 'topk(10, x)'],
      ['rank', 'step'],
    ]);
    expect(writeExploreParams([], { ...p, rank: 'mean' })).toEqual([['q', 'topk(10, x)']]);
    expect(readExploreParams([['rank', 'foo']]).rank).toBe('mean');
    expect(readExploreParams([['rank', 'p95']]).rank).toBe('p95');
    expect(DEFAULT_EXPLORE.rank).toBe('mean');
  });
});
