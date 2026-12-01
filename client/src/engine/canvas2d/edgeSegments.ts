/**
 * A line's segments across the plot's edges (Canvas 2D). `lineColumns` bins only the samples inside
 * the window, so on its own a line ends at its last sample in view and a sample entering the view
 * (a pan, the refresh follow's glide) pops in with its whole segment. These are the segments from
 * the last sample at or before each edge to the first one past it, both finite, drawn clipped to
 * the plot: the line runs to the edge and a new point slides in along its segment, as the engine
 * draws it. The end in view meets the column the line is drawn through. The line's area takes the
 * same joins (`edgeJoins`, `area.ts`), so it runs to the edge with the line.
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

/** One join across an edge of the plot: from (xa, va) to (xb, vb), CSS px and values, xa < xb. */
export interface EdgeJoin {
  readonly xa: number;
  readonly va: number;
  readonly xb: number;
  readonly vb: number;
}

/**
 * The joins of `s` across the plot's left edge (`lead`) and right edge (`trail`), both ends finite;
 * one join crossing both edges (no sample in view) is the `lead`. The end in view is at its column's
 * centre (where the line and the area are drawn), the end outside at its true x.
 */
export function edgeJoins(
  s: SeriesFrame,
  w: TimeWindow,
  plot: PlotRect,
): { readonly lead: EdgeJoin | null; readonly trail: EdgeJoin | null } {
  const ts = s.timestamps;
  const n = columnCount(plot);
  const span = w.toMs - w.fromMs;
  if (ts.length < 2 || n === 0 || !(span > 0)) return { lead: null, trail: null };
  const inView = (t: number): boolean => t >= w.fromMs && t <= w.toMs;
  const xOf = (t: number): number =>
    inView(t) ? plot.x + columnOf(t, w, n) + 0.5 : plot.x + ((t - w.fromMs) / span) * plot.width;
  const join = (a: number): EdgeJoin | null => {
    if (a < 0 || a + 1 >= ts.length) return null;
    const ta = ts[a] ?? NaN;
    const tb = ts[a + 1] ?? NaN;
    const va = s.values[a] ?? NaN;
    const vb = s.values[a + 1] ?? NaN;
    if (!Number.isFinite(va) || !Number.isFinite(vb) || !(tb > ta)) return null;
    return { xa: xOf(ta), va, xb: xOf(tb), vb };
  };
  const left = firstAt(ts, w.fromMs, false) - 1;
  const right = firstAt(ts, w.toMs, true) - 1;
  return { lead: join(left), trail: right === left ? null : join(right) };
}

export function drawEdgeSegments(
  ctx: Ctx2D,
  s: SeriesFrame,
  w: TimeWindow,
  plot: PlotRect,
  y: (v: number) => number,
  colour: string | CanvasGradient,
  lineWidth: number,
): void {
  const { lead, trail } = edgeJoins(s, w, plot);
  if (lead === null && trail === null) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  ctx.strokeStyle = colour;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (const j of [lead, trail]) {
    if (j === null) continue;
    ctx.moveTo(j.xa, y(j.va));
    ctx.lineTo(j.xb, y(j.vb));
  }
  ctx.stroke();
  ctx.restore();
}
