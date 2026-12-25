/**
 * The one-point-per-CSS-px reduction (ADR-0014 §4). A series becomes one column per CSS px of the
 * plot, keeping the finite min, max and last of each column (with their timestamps), the NaN-free
 * runs inside it, and whether a gap precedes its last sample; bucketed data is merged to at most
 * one bucket per CSS px. Work is linear in the input.
 */
import { bucketEnd } from '../../data/frames';
import type { PlotRect, TimeWindow } from '../api';

export interface Run {
  readonly min: number;
  readonly max: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly count: number;
}

export interface Column {
  /** Column index 0..width−1. */
  readonly x: number;
  readonly min: number;
  readonly max: number;
  readonly last: number;
  /** The first finite sample (the incoming join ends here, #282 Part 2b). */
  readonly first: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly lastMs: number;
  /** Finite samples in the column. */
  readonly count: number;
  /** Maximal NaN-free runs in the column, in time order (≥ 1). */
  readonly runs: readonly Run[];
  /** A NaN lies after the previous finite sample (any column) and before `last`. */
  readonly breakBefore: boolean;
  /** A NaN lies after the previous finite sample (any column) and before `first`: no join in. */
  readonly gapLead: boolean;
  /** A NaN lies between `first` and `last`: the line breaks inside the column. */
  readonly gapInner: boolean;
}

interface MutableRun {
  min: number;
  max: number;
  minMs: number;
  maxMs: number;
  count: number;
}

interface MutableColumn extends MutableRun {
  x: number;
  first: number;
  last: number;
  lastMs: number;
  runs: MutableRun[];
  breakBefore: boolean;
  gapLead: boolean;
  gapInner: boolean;
}

/** The plot's whole CSS px columns. */
export function columnCount(plot: PlotRect): number {
  return Math.max(0, Math.floor(plot.width));
}

/** The column of time `t` in `w` over `n` columns, clamped to the plot. */
export function columnOf(t: number, w: TimeWindow, n: number): number {
  const x = Math.floor(((t - w.fromMs) / (w.toMs - w.fromMs)) * n);
  return Math.min(n - 1, Math.max(0, x));
}

export function lineColumns(
  ts: Float64Array,
  vs: Float64Array,
  w: TimeWindow,
  plot: PlotRect,
): (Column | null)[] {
  const n = columnCount(plot);
  const out: (MutableColumn | null)[] = Array.from({ length: n }, () => null);
  if (n === 0 || !(w.toMs > w.fromMs)) return out;
  // A NaN seen since the last finite sample, and whether the current run is open.
  let gap = false;
  let current: MutableColumn | null = null;
  let run: MutableRun | null = null;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i] ?? NaN;
    if (!(t >= w.fromMs && t <= w.toMs)) continue;
    const v = vs[i] ?? NaN;
    if (!Number.isFinite(v)) {
      gap = true;
      run = null;
      continue;
    }
    const x = columnOf(t, w, n);
    if (current === null || current.x !== x) {
      run = { min: v, max: v, minMs: t, maxMs: t, count: 1 };
      current = {
        x,
        min: v,
        max: v,
        minMs: t,
        maxMs: t,
        count: 1,
        first: v,
        last: v,
        lastMs: t,
        runs: [run],
        breakBefore: gap,
        gapLead: gap,
        gapInner: false,
      };
      out[x] = current;
      gap = false;
      continue;
    }
    if (v < current.min) {
      current.min = v;
      current.minMs = t;
    }
    if (v > current.max) {
      current.max = v;
      current.maxMs = t;
    }
    current.last = v;
    current.lastMs = t;
    current.count += 1;
    if (gap) {
      current.breakBefore = true;
      current.gapInner = true;
    }
    gap = false;
    if (run === null) {
      run = { min: v, max: v, minMs: t, maxMs: t, count: 1 };
      current.runs.push(run);
    } else {
      if (v < run.min) {
        run.min = v;
        run.minMs = t;
      }
      if (v > run.max) {
        run.max = v;
        run.maxMs = t;
      }
      run.count += 1;
    }
  }
  return out;
}

/** Defined with the frame data (#192: the Inspector's bucket targets use it too). */
export { bucketEnd } from '../../data/frames';

/**
 * `'zero'`: a non-finite count adds 0 (bars). `'missing'`: a merged cell is NaN when any of its
 * constituent counts is non-finite (heatmap; T02 §4.4 gaps rule, plan #63 §4.3.1).
 */
export type MergeMissing = 'zero' | 'missing';

/**
 * Buckets merged to at most one per CSS px column, `stride` counts per bucket summed (non-finite
 * counts as 0, or a NaN merged cell under `'missing'`). A bucket is kept when its interval [start, end) overlaps the window, and is placed
 * at its start clipped to the window, so a bucket that begins before `from` still covers the left
 * edge; buckets wholly outside the window are dropped, never merged into the edge columns. A group
 * starts at its first (clipped) bucket; `endMs` is the clipped end of the last kept bucket; `binned`:
 * some group has several buckets. Used when there are more buckets than CSS px.
 */
export function mergeBuckets(
  ts: Float64Array,
  counts: Float64Array,
  stride: number,
  w: TimeWindow,
  plot: PlotRect,
  missing: MergeMissing = 'zero',
): { ts: Float64Array; counts: Float64Array; endMs: number; binned: boolean } {
  const n = columnCount(plot);
  const starts: number[] = [];
  const sums: number[] = [];
  let lastX = -1;
  let endMs = w.toMs;
  let binned = false;
  for (let i = 0; i < ts.length; i++) {
    const start = ts[i] ?? NaN;
    const end = bucketEnd(ts, i, w.toMs);
    if (!(start < w.toMs && end > w.fromMs)) continue;
    const t = Math.max(start, w.fromMs);
    endMs = Math.min(end, w.toMs);
    const x = n === 0 ? 0 : columnOf(t, w, n);
    if (x !== lastX || starts.length === 0) {
      starts.push(t);
      for (let b = 0; b < stride; b++) sums.push(0);
      lastX = x;
    } else binned = true;
    const base = (starts.length - 1) * stride;
    for (let b = 0; b < stride; b++) {
      const c = counts[i * stride + b] ?? 0;
      if (Number.isFinite(c)) sums[base + b] = (sums[base + b] ?? 0) + c;
      else if (missing === 'missing') sums[base + b] = NaN;
    }
  }
  return { ts: new Float64Array(starts), counts: new Float64Array(sums), endMs, binned };
}

/** Stub (#849): one bar per pixel, always the sum. */
export function mergeBars(
  ts: Float64Array,
  values: Float64Array,
  stride: number,
  w: TimeWindow,
  plot: PlotRect,
  _by: 'sum' | 'highest',
) {
  const m = mergeBuckets(ts, values, stride, w, plot);
  return { ts: m.ts, at: m.ts, values: m.counts, endMs: m.endMs, steps: m.binned ? 2 : 1 };
}

const SNAP_UNITS_MS: readonly number[] = [
  1_000, 5_000, 10_000, 15_000, 30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000, 86_400_000,
];

/** The brush snap unit: the smallest of 1 s … 1 d that is at least 4 CSS px of time (§4.3). */
export function brushSnapUnit(msPerPx: number): number {
  return SNAP_UNITS_MS.find((u) => u >= 4 * msPerPx) ?? 86_400_000;
}
