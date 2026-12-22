import { describe, expect, it } from 'vitest';
import { DEFAULT_ROLLUPS } from '../test/rangeApi';
import {
  BUCKET_STEPS,
  RUN_BUCKETS,
  bucketLastMs,
  bucketOf,
  bucketStartMs,
  padOf,
  settleMs,
  windowsOf,
} from './buckets';
import { MAX_STEPS, PROM_LADDER_MS } from './step';

describe('bucket math (#304 §3.1)', () => {
  it('bucket math', () => {
    expect(bucketOf(3_840_000, 15_000)).toBe(1);
    expect(bucketOf(3_839_999, 15_000)).toBe(0);
    expect(bucketStartMs(1, 15_000)).toBe(3_840_000);
    expect(bucketLastMs(0, 15_000)).toBe(3_825_000);
  });
});

describe('requests of one length (#811, ADR-0087)', () => {
  it('windowsOf', () => {
    expect(windowsOf([10, 11, 12, 13, 14, 15, 16], 5)).toEqual([
      { k0: 12, k1: 17, need: 12 },
      { k0: 7, k1: 12, need: 10 },
    ]);
    expect(windowsOf([16], 5)).toEqual([{ k0: 12, k1: 17, need: 16 }]);
    expect(windowsOf([3, 20], 5)).toEqual([
      { k0: 16, k1: 21, need: 20 },
      { k0: 0, k1: 5, need: 3 },
    ]);
    expect(windowsOf([1], 5)).toEqual([{ k0: 0, k1: 5, need: 1 }]);
    expect(windowsOf([], 5)).toEqual([]);
    // Any order, repeats allowed.
    expect(windowsOf([7, 9, 7, 8], 2)).toEqual([
      { k0: 8, k1: 10, need: 8 },
      { k0: 6, k1: 8, need: 7 },
    ]);
  });

  it('every ladder step has a length', () => {
    // [step s, buckets, pad, level s with the documented defaults]
    const table = [
      [15, 4, 48, 60],
      [30, 3, 24, 60],
      [60, 5, 12, 60],
      [120, 2, 6, 60],
      [300, 1, 4, 60],
      [600, 3, 12, 720],
      [720, 3, 10, 720],
      [900, 2, 8, 720],
      [1_800, 1, 4, 720],
      [3_600, 4, 24, 7_200],
      [7_200, 4, 12, 7_200],
      [10_800, 2, 8, 7_200],
      [21_600, 1, 4, 7_200],
      [43_200, 1, 4, 86_400],
      [86_400, 4, 4, 86_400],
    ];
    const got = PROM_LADDER_MS.map((stepMs) => {
      const n = RUN_BUCKETS.get(stepMs) ?? NaN;
      const points = BUCKET_STEPS * n - 1 + padOf(stepMs);
      expect(points).toBeLessThanOrEqual(MAX_STEPS);
      const level = DEFAULT_ROLLUPS.filter(([from]) => from <= (points * stepMs) / 1000).at(-1);
      return [stepMs / 1000, n, padOf(stepMs), level?.[1] ?? 0];
    });
    expect(got).toEqual(table);
    expect(padOf(1_000)).toBe(4);
  });

  it('settleMs: five minutes, or the pad when it is longer', () => {
    expect(settleMs(15_000, 0)).toBe(300_000);
    expect(settleMs(60_000, 12)).toBe(720_000);
    expect(settleMs(300_000, 4)).toBe(1_200_000);
  });
});
