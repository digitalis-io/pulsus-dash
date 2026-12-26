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
 * A heatmap's buckets merged to at most one per CSS px column: each cell, `stride` per bucket, is the
 * highest of its steps, so a burst stays and the number is one that was counted (T02 §4.4, #857); NaN only when
 * every step's is. A bucket is kept when its interval [start, end) overlaps the window, and is placed at
 * its start clipped to the window (`ts`), so one that begins before `from` still covers the left
 * edge; buckets wholly outside are dropped, never merged into the edge columns. `at` has the columns' own
 * starts, `steps` how many each has, `toMs` the last one's own end and `endMs` that end clipped. Used when there are more
 * buckets than CSS px.
 */
export function mergeBuckets(
  ts: Float64Array,
  counts: Float64Array,
  stride: number,
  w: TimeWindow,
  plot: PlotRect,
): {
  ts: Float64Array;
  at: Float64Array;
  counts: Float64Array;
  steps: Uint32Array;
  endMs: number;
  toMs: number;
} {
  const n = columnCount(plot);
  const starts: number[] = [];
  const at: number[] = [];
  const out: number[] = [];
  const steps: number[] = [];
  let lastX = -1;
  let toMs = w.toMs;
  for (let i = 0; i < ts.length; i++) {
    const start = ts[i] ?? NaN;
    const end = bucketEnd(ts, i, w.toMs);
    if (!(start < w.toMs && end > w.fromMs)) continue;
    const t = Math.max(start, w.fromMs);
    toMs = end;
    const x = n === 0 ? 0 : columnOf(t, w, n);
    if (x !== lastX || starts.length === 0) {
      starts.push(t);
      at.push(start);
      steps.push(0);
      for (let b = 0; b < stride; b++) out.push(NaN);
      lastX = x;
    }
    steps[steps.length - 1] = (steps[steps.length - 1] ?? 0) + 1;
    const base = (starts.length - 1) * stride;
    for (let b = 0; b < stride; b++) {
      const c = counts[i * stride + b] ?? NaN;
      if (Number.isFinite(c) && !((out[base + b] ?? NaN) >= c)) out[base + b] = c;
    }
  }
  return {
    ts: new Float64Array(starts),
    at: new Float64Array(at),
    counts: new Float64Array(out),
    steps: new Uint32Array(steps),
    endMs: Math.min(toMs, w.toMs),
    toMs,
  };
}

/** Steps narrower than this (CSS px) are merged, into bars of at least `MERGED_BAR_PX` (#849). */
const MIN_STEP_PX = 2;
const MERGED_BAR_PX = 4;

export interface MergedBars {
  /** Each bar's start, clipped to the window. */
  readonly ts: Float64Array;
  /** The time of the step it shows: the highest one's, a sum's first. */
  readonly at: Float64Array;
  /** Row-major by bar, `stride` values each; NaN where the bar has none. */
  readonly values: Float64Array;
  /** The clipped end of the last bar; undefined: nothing was merged or left out. */
  readonly endMs: number | undefined;
  /** Steps per bar; 1 = nothing is merged. */
  readonly steps: number;
}

/** The least time between two of `ts`; Infinity with fewer. */
export function minStep(ts: Float64Array): number {
  let step = Infinity;
  for (let i = 1; i < ts.length; i++) {
    const d = (ts[i] ?? 0) - (ts[i - 1] ?? 0);
    if (d > 0 && d < step) step = d;
  }
  return step;
}

/**
 * The time bars of the window (T02 §4.4, #849), as `mergeBuckets` keeps and clips them. Steps under
 * 2 CSS px are merged into bars of 4 or more, the same number into every bar (those at the window's edges have the part in view) and
 * always the same steps, so nothing changes while the window moves. `by`: `sum` adds up (counts of
 * log lines only); `highest` is the step that is drawn highest (its positive values; its total
 * when no step has one), whole (all its series; the first of equals), so the bar is a value that existed and a peak stays.
 */
export function mergeBars(
  ts: Float64Array,
  values: Float64Array,
  stride: number,
  w: TimeWindow,
  plot: PlotRect,
  by: 'sum' | 'highest',
): MergedBars {
  const step = minStep(ts);
  const px = columnCount(plot);
  const stepPx = (px * step) / (w.toMs - w.fromMs);
  const steps = px === 0 || stepPx >= MIN_STEP_PX ? 1 : Math.ceil(MERGED_BAR_PX / stepPx - 1e-9);
  if (steps === 1 && ts.length <= px) return { ts, at: ts, values, endMs: undefined, steps };
  const starts: number[] = [];
  const at: number[] = [];
  const out: number[] = [];
  let lastGroup = NaN;
  let best = -Infinity;
  let endMs = w.toMs;
  for (let i = 0; i < ts.length; i++) {
    const start = ts[i] ?? NaN;
    const end = bucketEnd(ts, i, w.toMs);
    if (!(start < w.toMs && end > w.fromMs)) continue;
    endMs = Math.min(end, w.toMs);
    const group = steps === 1 ? i : Math.floor(start / (steps * step));
    if (group !== lastGroup) {
      lastGroup = group;
      best = -Infinity;
      starts.push(Math.max(start, w.fromMs));
      at.push(start);
      for (let b = 0; b < stride; b++) out.push(NaN);
    }
    const base = (starts.length - 1) * stride;
    let total = NaN;
    let above = 0;
    for (let b = 0; b < stride; b++) {
      const v = values[i * stride + b] ?? NaN;
      if (!Number.isFinite(v)) continue;
      total = (total || 0) + v;
      if (v > 0) above += v;
      if (by === 'sum') out[base + b] = (out[base + b] || 0) + v;
    }
    const height = above > 0 ? above : total;
    if (by === 'highest' && height > best) {
      best = height;
      at[at.length - 1] = start;
      for (let b = 0; b < stride; b++) out[base + b] = values[i * stride + b] ?? NaN;
    }
  }
  return {
    ts: new Float64Array(starts),
    at: new Float64Array(at),
    values: new Float64Array(out),
    endMs,
    steps,
  };
}

const SNAP_UNITS_MS: readonly number[] = [
  1_000, 5_000, 10_000, 15_000, 30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000,
  // The steps of wide bars (#849): a drag over one of 6 h in 7 days isn't lost to a snap to days.
  10_800_000, 21_600_000, 43_200_000, 86_400_000,
];

/** The brush snap unit: the smallest of 1 s … 1 d that is at least 4 CSS px of time (§4.3). */
export function brushSnapUnit(msPerPx: number): number {
  return SNAP_UNITS_MS.find((u) => u >= 4 * msPerPx) ?? 86_400_000;
}

/**
 * The span a drag from `a` to `b` (a ≤ b, both in `w`) over a plot `widthPx` wide selects (T02 §4.3): both ends
 * to the nearest `brushSnapUnit`. Over time bars of a known step (`stepMs`, #855) at least 4 px wide, whole bars:
 * each end goes to the nearer edge of its bar as drawn (cut by the window's edge or not), and a drag
 * within one bar selects it. Bars stand on multiples of their step.
 */
export function brushSpan(
  a: number,
  b: number,
  w: TimeWindow,
  widthPx: number,
  stepMs: number | undefined,
): TimeWindow {
  const msPerPx = (w.toMs - w.fromMs) / widthPx;
  if (stepMs === undefined || stepMs < 4 * msPerPx) {
    const u = brushSnapUnit(msPerPx);
    return { fromMs: Math.round(a / u) * u, toMs: Math.round(b / u) * u };
  }
  const start = (t: number): number => Math.floor(t / stepMs) * stepMs;
  const edge = (t: number): number => {
    const s = start(t);
    const left = t - Math.max(s, w.fromMs);
    return t === s || left < Math.min(s + stepMs, w.toMs) - t ? s : s + stepMs;
  };
  const fromMs = edge(a);
  // No later than the window: a range up to now can't show a time after it, and the page would move it back.
  const end = (t: number): number => Math.min(t, w.toMs);
  const toMs = end(edge(b));
  if (toMs > fromMs) return { fromMs, toMs };
  const only = start((a + b) / 2);
  return { fromMs: only, toMs: end(only + stepMs) };
}
