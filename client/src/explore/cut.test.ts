/** `unit:cut`: what is held whole is cut here as the server would cut it, and what is repeated to a source that doesn't give all series (T07-043). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/types';
import type { RankStat } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { plannedAs } from '../test/exploreTestKit';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { cutHeld, manyInError, manyOf } from './cut';
import { statOf } from '../vis/highest';
import type { RunOutcome } from './useExploreRun';

const frame = (labels: Record<string, string>, values: number[]): SeriesFrame => ({
  key: JSON.stringify(labels),
  labels,
  timestamps: Float64Array.from(values, (_, i) => i),
  values: Float64Array.from(values),
});
const answer = (text: string, series: SeriesFrame[], histogram = false): RunOutcome => ({
  text,
  planned: plannedAs(text, { histogram }),
  result: {
    kind: 'series',
    source: 'range',
    stepMs: 1,
    series,
    completeness: EMPTY_COMPLETENESS,
  },
  durationMs: 1,
});
const shown = (o: RunOutcome): string[] =>
  o.result.kind === 'series' ? o.result.series.map((s) => s.labels['i'] ?? '') : [];
const by = (o: Partial<Parameters<typeof cutHeld>[1]> = {}) =>
  ({ most: 2, by: 'mean', buckets: false, ...o }) as const;

describe('unit:cut', () => {
  // The cases of TestSelectTopNaN on the server: both must keep the same lines.
  const ss = [
    [90, NaN, 90],
    [1, 1, 1],
    [2, 2, 2],
    [3, Infinity, Infinity],
    [NaN, NaN, NaN],
  ].map((v, i) => frame({ i: 'abcde'.charAt(i) }, v));

  it.each(['mean', 'max', 'p95', 'last'] as const)(
    'keeps the highest %s in their order; a moment without a number doesn’t count',
    (stat) => {
      const o = cutHeld(answer('w', ss), by({ by: stat }));
      expect(shown(o)).toEqual(['a', 'd']);
      expect(o.planned.top).toEqual({ k: 2, by: stat, series: 5, partial: false });
    },
  );

  it('cuts the cases that the server has too as it does (unit:top-cases)', () => {
    interface Case {
      readonly by: RankStat;
      readonly k: number;
      readonly series: readonly (readonly (string | null)[])[];
      readonly kept: readonly number[];
    }
    const cases = JSON.parse(
      readFileSync(join(__dirname, '../../../wire/fixtures/top/cases.json'), 'utf8'),
    ) as readonly Case[];
    expect(cases.length).toBeGreaterThanOrEqual(300);
    // Go writes infinities so.
    const number = (p: string | null): number =>
      p === null || p === 'NaN' ? NaN : Number(p.replace('Inf', 'Infinity'));
    const wrong = cases.filter((c) => {
      const all = c.series.map((points, i) => frame({ i: String(i) }, points.map(number)));
      const kept = shown(cutHeld(answer('w', all), by({ most: c.k, by: c.by }))).map(Number);
      return JSON.stringify(kept) !== JSON.stringify(c.kept);
    });
    expect(wrong).toEqual([]);
  });

  it('p95 is between two values, as the server has it', () => {
    expect(statOf(frame({}, [4, 1, 3, 2]), 'p95')).toBeCloseTo(3.85, 12);
  });

  it('of equal ones the labels decide, and what has no number is last', () => {
    const same = [frame({ i: 'b' }, [1]), frame({ i: 'e' }, [NaN]), frame({ i: 'a' }, [1])];
    expect(shown(cutHeld(answer('w', same), by({ most: 1 })))).toEqual(['a']);
    expect(shown(cutHeld(answer('w', same), by()))).toEqual(['b', 'a']);
  });

  it('leaves what isn’t to be cut: few, a top of its own, a histogram in one picture', () => {
    const few = answer('w', ss);
    expect(cutHeld(few, by({ most: 5 }))).toBe(few);
    expect(cutHeld(few, by({ most: null }))).toBe(few);
    const own = answer('topk(1, w)', ss);
    expect(cutHeld(own, by())).toBe(own);
    const les = ['1', '2', '+Inf'].map((le) => frame({ le }, [1]));
    const heat = answer('rate(x_bucket[5m])', les, true);
    expect(cutHeld(heat, by({ buckets: true }))).toBe(heat);
    expect(shown(cutHeld(heat, by()))).toHaveLength(2);
    // An answer that has other lines too is none.
    const mixed = answer('x_bucket or y', [...les, frame({ i: 'y' }, [9])], true);
    expect(shown(cutHeld(mixed, by({ buckets: true })))).toHaveLength(2);
  });

  it('repeats what a source said, the same moment for a quarter of the range', () => {
    const top = { k: 2, by: 'mean', series: 9, partial: true } as const;
    const range = { fromMs: 0, toMs: 100 };
    expect(manyOf({ top: { ...top, partial: false } }, range)).toBeUndefined();
    expect(manyOf({ top }, range)).toEqual({ series: 9, eachMoment: true });
    expect(manyOf({ top: { ...top, asOfMs: 75 } }, range)).toEqual({ series: 9, asOfMs: 75 });
    expect(manyOf({ top: { ...top, asOfMs: 74 } }, range)).toEqual({ series: 9 });
    expect(manyOf({ top: { ...top, asOfMs: 1 } }, null)).toEqual({ series: 9, asOfMs: 1 });
    const rank = { applied: false, by: 'mean', reason: 'too_many', series: 7 } as const;
    expect(manyOf({ rank }, range)).toEqual({ series: 7 });
    expect(manyOf({ rank: { ...rank, reason: 'shape' } }, range)).toBeUndefined();
  });

  it('reads it from an error too', () => {
    const e = new ApiError('timeout', 'x', { detail: { hint: { many: { series: 12 } } } });
    expect(manyInError(e)).toEqual({ series: 12 });
    expect(manyInError(new ApiError('timeout', 'x'))).toBeUndefined();
    expect(manyInError(new Error('x'))).toBeUndefined();
  });
});
