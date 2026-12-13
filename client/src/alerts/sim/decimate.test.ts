/**
 * The chart's decimation (#673 §3.3, §4.2; r3 #1): per bucket, each finite run's min and max at
 * their own ticks, and a NaN point at the first tick of every NaN run, so no line joins samples
 * across missing data.
 */
import { describe, expect, it } from 'vitest';
import { decimate } from './decimate';

const pairs = (r: { ts: Float64Array; vs: Float64Array }): [number, number][] =>
  Array.from(r.ts, (t, i) => [t, r.vs[i] ?? NaN]);

/** No two consecutive finite output points have a NaN input tick between them. */
function keepsGaps(v: Float64Array, r: { ts: Float64Array; vs: Float64Array }): boolean {
  for (let k = 1; k < r.ts.length; k++) {
    const a = r.vs[k - 1] ?? NaN;
    const b = r.vs[k] ?? NaN;
    if (Number.isNaN(a) || Number.isNaN(b)) continue;
    for (let i = (r.ts[k - 1] ?? 0) + 1; i < (r.ts[k] ?? 0); i++) {
      if (Number.isNaN(v[i] ?? NaN)) return false;
    }
  }
  return true;
}

describe('decimate (#673 §3.3)', () => {
  it('decimate', () => {
    const N = NaN;
    const v = Float64Array.from([
      ...[1, 5, N, N, 9, 2, 2, 2, 2, 2],
      ...[N, N, N, N, N, N, N, N, N, N],
      ...[N, N, 3, 4, 4, 4, 4, 4, 4, N],
      ...[7, 7, 7, 7, 7, 7, 7, 7, 7, 7],
    ]);
    const r = decimate(0, 1, v, 4);
    expect(pairs(r)).toEqual([
      [0, 1],
      [1, 5],
      [2, NaN],
      [4, 9],
      [5, 2],
      [10, NaN],
      [20, NaN],
      [22, 3],
      [23, 4],
      [29, NaN],
      [30, 7],
    ]);
    expect(keepsGaps(v, r)).toBe(true);

    const n = 43_201;
    const clean = new Float64Array(n);
    for (let i = 0; i < n; i++) clean[i] = 50 + 20 * Math.sin((2 * Math.PI * i) / 1_440) + i / n;
    const c = decimate(0, 1, clean, 2_000);
    expect(c.ts.length).toBeGreaterThan(0);
    expect(c.ts.length).toBeLessThanOrEqual(4_000);
    for (let k = 1; k < c.ts.length; k++) {
      expect(c.ts[k] ?? 0).toBeGreaterThan(c.ts[k - 1] ?? 0);
    }
    expect(Math.min(...c.vs)).toBe(Math.min(...clean));
    expect(Math.max(...c.vs)).toBe(Math.max(...clean));
    expect(keepsGaps(clean, c)).toBe(true);
  });
});
