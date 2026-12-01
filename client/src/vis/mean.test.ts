// unit:compensated-mean (#549): the mean reducer's arithmetic is the server's ranking mean.
import { describe, expect, it } from 'vitest';
import { compensatedMean } from './mean';
import { reduceSeries } from './reduce';

const series = (key: string, ...values: number[]) => ({
  key,
  labels: { s: key },
  timestamps: Float64Array.from(values, (_, i) => i * 15_000),
  values: Float64Array.from(values),
});

describe('compensatedMean', () => {
  it('large values that cancel keep the small ones, so the reducer ranks as the server does', () => {
    // The server's topk(1) by finite mean keeps A (rank_test.go TestSelectRankedCancel).
    const a = reduceSeries(series('a', 1e16, 1, -1e16), 'mean');
    const b = reduceSeries(series('b', 0.1, 0.1, 0.1), 'mean');
    expect(a).toBeCloseTo(1 / 3, 12);
    expect(b).toBeCloseTo(0.1, 12);
    expect(a).toBeGreaterThan(b);
  });

  it('turns to the incremental mean before the sum would overflow', () => {
    expect(compensatedMean([1e308, 1e308], true)).toBe(1e308);
    const m = compensatedMean([1e308, 1.2e308], true);
    expect(Number.isFinite(m)).toBe(true);
    expect(m).toBeCloseTo(1.1e308, -295);
  });

  it('finite skips NaN and ±Inf; else an infinity wins and both are NaN', () => {
    expect(compensatedMean([1, Infinity, 3, NaN], true)).toBe(2);
    expect(compensatedMean([Infinity, -Infinity], true)).toBeNaN();
    expect(compensatedMean([1, Infinity, NaN], false)).toBe(Infinity);
    expect(compensatedMean([1, Infinity, -Infinity], false)).toBeNaN();
    expect(compensatedMean([1, NaN, 3], false)).toBe(2);
    expect(compensatedMean([], false)).toBeNaN();
  });
});
