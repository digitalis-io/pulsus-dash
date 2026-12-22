/**
 * The range store's buckets (#304 §3.1, §A.11): bucket `k` of a step covers the grid points
 * `k·256·step … (k·256 + 255)·step`. A PromQL range value at a grid time depends only on that time,
 * the step and the request's length (which picks PulsusDB's rollup level, #811), so buckets fetched
 * apart by requests of one length stitch into one chart at one level.
 */
export const BUCKET_STEPS = 256;

export const bucketOf = (tMs: number, stepMs: number): number =>
  Math.floor(tMs / (BUCKET_STEPS * stepMs));
export const bucketStartMs = (k: number, stepMs: number): number => k * BUCKET_STEPS * stepMs;
export const bucketLastMs = (k: number, stepMs: number): number =>
  (k * BUCKET_STEPS + BUCKET_STEPS - 1) * stepMs;

/** Buckets `k0 ≤ k < k1`. */
export interface Run {
  readonly k0: number;
  readonly k1: number;
}

/**
 * Step in ms → buckets of one request: every request of a step has one length (#811, ADR-0087).
 * PulsusDB picks the rollup level from a request's length, so equal lengths give equal levels
 * wherever its switch points are. The level each gets with the documented ones is in
 * docs/client/range-store.md.
 */
export const RUN_BUCKETS: ReadonlyMap<number, number> = new Map([
  [15e3, 4],
  [30e3, 3],
  [60e3, 4],
  [120e3, 2],
  [300e3, 1],
  [600e3, 3],
  [720e3, 3],
  [900e3, 2],
  [1800e3, 1],
  [3600e3, 4],
  [7200e3, 4],
  [10800e3, 2],
  [21600e3, 1],
  [43200e3, 1],
  [86400e3, 4],
]);

/** The pad of a step not listed: 4 points. The others cover one block of the next level. */
const PADS: ReadonlyMap<number, number> = new Map([
  [15e3, 48],
  [30e3, 24],
  [60e3, 12],
  [120e3, 6],
  [600e3, 12],
  [720e3, 10],
  [900e3, 8],
  [3600e3, 24],
  [7200e3, 12],
  [10800e3, 8],
]);
/** Points asked for past the last bucket and dropped: the end cuts no kept point's block. */
export const padOf = (stepMs: number): number => PADS.get(stepMs) ?? 4;

/** A bucket that ends this long before its anchor is settled: its last blocks are complete. */
export const settleMs = (stepMs: number, pad: number): number => Math.max(300_000, pad * stepMs);

/** A request's buckets; `need`: the oldest bucket it is asked for (the newest is `k1 − 1`). */
export interface Window extends Run {
  readonly need: number;
}

/**
 * Windows of exactly `n` buckets that cover `ks` (any order, repeats allowed), newest first. Each
 * ends at the newest bucket not covered yet, or starts at 0 if it would start below.
 */
export function windowsOf(ks: readonly number[], n: number): Window[] {
  const out: Window[] = [];
  for (const k of [...new Set(ks)].sort((a, b) => b - a)) {
    const last = out.at(-1);
    if (last !== undefined && k >= last.k0) {
      out[out.length - 1] = { ...last, need: k };
      continue;
    }
    const k0 = Math.max(0, k + 1 - n);
    out.push({ k0, k1: k0 + n, need: k });
  }
  return out;
}

/** Every bucket of a run, ascending. */
export function bucketsOf(r: Run): number[] {
  const out: number[] = [];
  for (let k = r.k0; k < r.k1; k++) out.push(k);
  return out;
}
