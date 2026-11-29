/**
 * A line's segments across the plot's edges (Canvas 2D). `lineColumns` bins only the samples inside
 * the window, so on its own a line ends at its last sample in view and a sample entering the view
 * (a pan, the refresh follow's glide) pops in with its whole segment. These are the segments from
 * the last sample at or before each edge to the first one past it, both finite, drawn clipped to
 * the plot: the line runs to the edge and a new point slides in along its segment, as the engine
 * draws it. The end in view meets the column the line is drawn through.
 */
import type { PlotRect, SeriesFrame, TimeWindow } from '../api';
import { columnCount, columnOf } from './columns';
import type { Ctx2D } from './ctx';

/** The index of the first timestamp ≥ `t` (> `t` when `after`). */
function firstAt(ts: Float64Array, t: number, after: boolean): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const v = ts[mid] ?? NaN;
    if (after ? v <= t : v < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function drawEdgeSegments(
  ctx: Ctx2D,
  s: SeriesFrame,
  w: TimeWindow,
  plot: PlotRect,
  y: (v: number) => number,
  colour: string,
  lineWidth: number,
): void {
  const ts = s.timestamps;
  const n = columnCount(plot);
  const span = w.toMs - w.fromMs;
  if (ts.length < 2 || n === 0 || !(span > 0)) return;
  const inView = (t: number): boolean => t >= w.fromMs && t <= w.toMs;
  /** A sample's x: its column's centre in view (where the line is drawn), else its true x. */
  const xOf = (t: number): number =>
    inView(t) ? plot.x + columnOf(t, w, n) + 0.5 : plot.x + ((t - w.fromMs) / span) * plot.width;
  // The pairs that cross the left edge and the right edge (the same pair when none is in view).
  const left = firstAt(ts, w.fromMs, false);
  const right = firstAt(ts, w.toMs, true);
  const pairs = new Set<number>();
  if (left > 0 && left < ts.length) pairs.add(left - 1);
  if (right > 0 && right < ts.length) pairs.add(right - 1);
  let open = false;
  for (const a of pairs) {
    const ta = ts[a] ?? NaN;
    const tb = ts[a + 1] ?? NaN;
    const va = s.values[a] ?? NaN;
    const vb = s.values[a + 1] ?? NaN;
    if (!Number.isFinite(va) || !Number.isFinite(vb) || !(tb > ta)) continue;
    if (!open) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(plot.x, plot.y, plot.width, plot.height);
      ctx.clip();
      ctx.strokeStyle = colour;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      open = true;
    }
    ctx.moveTo(xOf(ta), y(va));
    ctx.lineTo(xOf(tb), y(vb));
  }
  if (!open) return;
  ctx.stroke();
  ctx.restore();
}
