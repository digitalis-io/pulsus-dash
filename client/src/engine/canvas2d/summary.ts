/** The `a11y` summary of a drawn frame (plan #58 §3.8): per-kind min, max and last. */
import type {
  FrameSummary,
  HeatmapFrame,
  PlotRect,
  SeriesFrame,
  TimeWindow,
  VisKind,
} from '../api';

export interface Stats {
  readonly min: number | null;
  readonly max: number | null;
  readonly last: number | null;
}

export const NONE: Stats = { min: null, max: null, last: null };

/** Line: min and max over every finite shown value; last = the highest last finite value. */
/** The first index with `t ≥ x` (`t > x` when `after`), in an increasing array. */
export function lowerBound(t: Float64Array, x: number, after = false): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const v = t[mid] ?? 0;
    if (after ? v <= x : v < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function lineStats(series: readonly SeriesFrame[], fit?: TimeWindow): Stats {
  let min = Infinity;
  let max = -Infinity;
  let last = -Infinity;
  for (const s of series) {
    let lastOf = NaN;
    // #304 §A.8: only the samples inside `fit` (binary search on the timestamps); absent = all.
    const lo = fit === undefined ? 0 : lowerBound(s.timestamps, fit.fromMs);
    const hi = fit === undefined ? s.values.length : lowerBound(s.timestamps, fit.toMs, true);
    for (let i = lo; i < hi; i++) {
      const v = s.values[i] ?? NaN;
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
      lastOf = v;
    }
    if (Number.isFinite(lastOf) && lastOf > last) last = lastOf;
  }
  return min === Infinity ? NONE : { min, max, last: last === -Infinity ? null : last };
}

/** Per-bucket stacked totals of series on one time grid (non-finite values count as 0); `above`: of positive values only. */
export function stackedTotals(series: readonly SeriesFrame[], above = false): Float64Array {
  const n = series[0]?.values.length ?? 0;
  const totals = new Float64Array(n);
  for (const s of series) {
    for (let i = 0; i < n; i++) {
      const v = s.values[i] ?? NaN;
      if (Number.isFinite(v) && (v > 0 || !above)) totals[i] = (totals[i] ?? 0) + v;
    }
  }
  return totals;
}

/**
 * The finite minimum and maximum of `values`, in one pass (no spread into `Math.min`/`Math.max`,
 * which throws past the engine's argument limit); `null` when there is no finite value.
 */
export function extent(values: ArrayLike<number>): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? NaN;
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min === Infinity ? null : { min, max };
}

/** Bars: min and max over the stacked totals; last = the last bucket's total. */
export function barStats(series: readonly SeriesFrame[]): Stats {
  const totals = stackedTotals(series);
  const e = extent(totals);
  if (e === null) return NONE;
  return { min: e.min, max: e.max, last: totals.at(-1) ?? null };
}

/** Heatmap: min and max over every cell count (zeros included); last = the last column's total. */
export function heatmapStats(h: HeatmapFrame): Stats {
  const b = h.bounds.length;
  const t = h.timestamps.length;
  if (b === 0 || t === 0) return NONE;
  let min = Infinity;
  let max = -Infinity;
  let last = 0;
  for (let i = 0; i < h.counts.length; i++) {
    const c = h.counts[i] ?? NaN;
    if (!Number.isFinite(c)) continue;
    if (c < min) min = c;
    if (c > max) max = c;
    if (i >= (t - 1) * b) last += c;
  }
  return min === Infinity ? NONE : { min, max, last };
}

export function frameSummary(
  kind: VisKind,
  w: TimeWindow,
  plot: PlotRect,
  total: number,
  shown: number,
  stats: Stats,
  valueAxis: FrameSummary['valueAxis'],
): FrameSummary {
  return {
    kind,
    seriesTotal: total,
    seriesShown: shown,
    fromMs: w.fromMs,
    toMs: w.toMs,
    min: stats.min,
    max: stats.max,
    last: stats.last,
    plot,
    valueAxis,
    thresholdLabels: [],
    eventLabels: [],
    // The geomap's camera is #234 Part 2's.
    geo: null,
  };
}
