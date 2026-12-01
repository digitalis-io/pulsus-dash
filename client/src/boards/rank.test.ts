// unit:rank-note (#543; SRF-079 AC 2): the note's text, what a run sends, and which texts may rank.
import { describe, expect, it } from 'vitest';
import { mayRank, rankFinite, rankKey, rankNote, rankNotes, rankToSend } from './rank';

describe('unit:rank-note', () => {
  it('names the set, or why it ran per step', () => {
    expect(rankNote({ applied: true, op: 'topk', k: 10, grouped: false, by: 'mean' })).toBe(
      'Top 10 by mean over the range',
    );
    expect(rankNote({ applied: true, op: 'bottomk', k: 3, grouped: true, by: 'last' })).toBe(
      'Bottom 3 per group by last value',
    );
    expect(rankNote({ applied: false, by: 'mean', reason: 'k' })).toBe(
      'Per step: k must be a number from 1 to 1000',
    );
    expect(rankNote({ applied: false, by: 'mean', reason: 'shape' })).toBe(
      'Per step: this query shape is ranked at each step',
    );
    expect(rankNote({ applied: false, by: 'max', reason: 'too_many', series: 577 })).toBe(
      'Too many series to rank over this range (577+); showing per step',
    );
  });

  it('one entry per ref, prefixed when more than one', () => {
    const top = { applied: true, op: 'topk', k: 10, grouped: false, by: 'mean' } as const;
    expect(rankNotes([{ ref: 'A', rank: top }])).toEqual(['Top 10 by mean over the range']);
    expect(
      rankNotes([
        { ref: 'A', rank: top },
        { ref: 'B', rank: { applied: false, reason: 'expression', expr: 'C' } },
      ]),
    ).toEqual(['A: Top 10 by mean over the range', 'B: Per step: used by expression C']);
  });

  it('rankToSend: the ranked kinds, step and texts without a top-k send none', () => {
    expect(rankToSend('line', undefined, 'topk(10,x)')).toBe('mean');
    expect(rankToSend('line', 'max', 'topk(10,x)')).toBe('max');
    expect(rankToSend('auto', undefined, 'bottomk(3, x)')).toBe('mean');
    expect(rankToSend('line', 'step', 'topk(10,x)')).toBeNull();
    expect(rankToSend('histogram', undefined, 'topk(10,x)')).toBeNull();
    expect(rankToSend('geomap', 'max', 'topk(10,x)')).toBeNull();
    expect(rankToSend('line', 'max', 'rate(x[5m])')).toBeNull();
  });
});

// unit:rank-reducing (#549): the reducing kinds rank by their own reducer.
describe('unit:rank-reducing', () => {
  const REDUCING = ['barchart', 'pie', 'bullet', 'gauge', 'bargauge', 'stat'] as const;
  const BY_REDUCER = [
    [undefined, 'last'],
    ['last', 'last'],
    ['mean', 'mean'],
    ['max', 'max'],
    ['first', 'last'],
    ['min', 'last'],
    ['sum', 'last'],
    ['count', 'last'],
  ] as const;

  it.each(REDUCING)('%s: the reducer names the statistic', (kind) => {
    for (const [reducer, want] of BY_REDUCER) {
      const options = reducer === undefined ? undefined : { reducer };
      expect(rankToSend(kind, undefined, 'topk(10,x)', options), `${kind} ${reducer}`).toBe(want);
    }
  });

  it('table: its first reducer names the statistic', () => {
    expect(rankToSend('table', undefined, 'topk(10,x)')).toBe('last');
    expect(rankToSend('table', undefined, 'topk(10,x)', { reducers: ['mean', 'last'] })).toBe(
      'mean',
    );
    expect(rankToSend('table', undefined, 'topk(10,x)', { reducers: ['max'] })).toBe('max');
    expect(rankToSend('table', undefined, 'topk(10,x)', { reducers: ['sum', 'max'] })).toBe('last');
  });

  it('an explicit rankBy wins; step and texts without a top-k send none', () => {
    expect(rankToSend('barchart', 'p95', 'topk(3,x)', { reducer: 'mean' })).toBe('p95');
    expect(rankToSend('pie', 'mean', 'topk(3,x)', { reducer: 'max' })).toBe('mean');
    expect(rankToSend('gauge', 'step', 'topk(3,x)', { reducer: 'mean' })).toBeNull();
    expect(rankToSend('stat', undefined, 'rate(x[5m])', { reducer: 'mean' })).toBeNull();
  });

  it('the reducing kinds rank on finite samples unless rankBy is set', () => {
    for (const kind of [...REDUCING, 'table']) {
      expect(rankFinite(kind, undefined), kind).toBe(true);
      expect(rankFinite(kind, 'last'), kind).toBe(false);
    }
    for (const kind of ['auto', 'line', 'bars', 'heatmap', 'stateTimeline', 'histogram']) {
      expect(rankFinite(kind, undefined), kind).toBe(false);
    }
    expect(rankKey('last', true)).toBe('last:finite');
    expect(rankKey('last', false)).toBe('last');
    expect(rankKey(null, true)).toBeNull();
  });

  it('the time kinds keep mean by default, whatever a reducer says', () => {
    expect(rankToSend('auto', undefined, 'topk(3,x)', { reducer: 'max' })).toBe('mean');
    expect(rankToSend('line', undefined, 'topk(3,x)')).toBe('mean');
  });
});

describe('grouped forms', () => {
  it('mayRank takes every grouping syntax and no string or comment', () => {
    for (const q of [
      'topk by (ns) (2, x)',
      'topk without (pod) (2, x)',
      'topk(2, x) by (ns)',
      'topk(2, x) without (pod)',
      'sum(topk(5, x))',
      'BOTTOMK(3, x)',
    ]) {
      expect(mayRank(q), q).toBe(true);
    }
    for (const q of ['rate(x[5m])', 'x{a="topk"}', "x{a='topk(1, y)'}", 'x # topk', 'mytopk(1)']) {
      expect(mayRank(q), q).toBe(false);
    }
  });
});
