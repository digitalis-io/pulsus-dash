/**
 * A board panel's alerts behind a line's series (#526 part B §3.2; T27-013 (b), (c), T27-010): the
 * range rules' areas on the value axis and the firing tint, drawn by `draw.ts` before the grid and
 * the marks, as the engine draws them under the series (`dash_scene::text_layer::alert_under`, the
 * same arithmetic; `alert-under.json` holds both to ±0.5 px).
 *
 * The tint is rasterised per pixel column: column `i` of `0 … ceil(width) − 1` is plot-relative
 * `[i, i + 1)`; an interval `[x0, x1)` (plot-relative, clamped to the plot; an open end the right
 * edge) touches column `i` when `x0 < i + 1` and `x1 > i`, a zero-width one `floor(x0)`; one wholly
 * outside the window touches none. A column takes the worst state that touches it (failing, then
 * degraded, then watch) and a run of one state is one rect, the last column clipped to the plot:
 * at most a rect a column, however many intervals, and none visible dropped.
 */
import { opacity } from '../../styles/tokens';
import type { AlertPaint, PlotRect, ThresholdState, TimeWindow } from '../api';
import type { Ctx2D } from './ctx';

/** An alert rect under the series: CSS px, its state colour at `alpha`. */
export interface UnderRect {
  readonly kind: 'area' | 'tint';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly state: ThresholdState;
  readonly alpha: number;
}

const RANK: Readonly<Record<ThresholdState, number>> = { watch: 1, degraded: 2, failing: 3 };
const STATE: readonly (ThresholdState | null)[] = [null, 'watch', 'degraded', 'failing'];

/** The firing tint's runs (§3.2): `x` absolute, at most `ceil(plot.width)` of them. */
export function tintRects(
  plot: PlotRect,
  window: TimeWindow,
  tint: AlertPaint['tint'],
): { x: number; width: number; state: ThresholdState }[] {
  const span = window.toMs - window.fromMs;
  const width = plot.width;
  if (!(span > 0 && width > 0)) return [];
  const n = Math.ceil(width);
  const col = new Uint8Array(n);
  const xOf = (t: number): number =>
    Math.min(width, Math.max(0, ((t - window.fromMs) / span) * width));
  const last = n - 1;
  for (const t of tint) {
    const from = t.fromMs;
    const to = t.toMs ?? window.toMs;
    if (!(Number.isFinite(from) && Number.isFinite(to)) || to < from) continue;
    const outside =
      from < to
        ? to <= window.fromMs || from >= window.toMs
        : from < window.fromMs || from > window.toMs;
    if (outside) continue;
    const x0 = xOf(from);
    const x1 = xOf(to);
    let i0: number;
    let i1: number;
    if (x1 > x0) {
      i0 = Math.min(Math.floor(x0), last);
      i1 = Math.min(Math.max(Math.ceil(x1) - 1, 0), last);
    } else {
      i0 = Math.min(Math.floor(x0), last);
      i1 = i0;
    }
    const r = RANK[t.state];
    for (let c = i0; c <= i1; c++) if ((col[c] ?? 0) < r) col[c] = r;
  }
  const out: { x: number; width: number; state: ThresholdState }[] = [];
  let i = 0;
  while (i < n) {
    const r = col[i] ?? 0;
    const start = i;
    while (i < n && col[i] === r) i++;
    const state = STATE[r] ?? null;
    if (state === null) continue;
    const end = i === n ? width : i;
    out.push({ x: plot.x + start, width: end - start, state });
  }
  return out;
}

/**
 * The rects behind the series (§3.2): each range area on the value axis (`y`: a value's y as the
 * axis draws it; null = the plot's edge), clamped to the plot, full width, at `opacity.alert-band`;
 * then the tint's runs, full height, at `opacity.alert-span`.
 */
export function alertUnderRects(
  plot: PlotRect,
  window: TimeWindow,
  y: (v: number) => number,
  paint: AlertPaint,
): UnderRect[] {
  const top = plot.y;
  const bottom = plot.y + plot.height;
  const clamp = (v: number): number => Math.min(bottom, Math.max(top, v));
  const out: UnderRect[] = [];
  for (const a of paint.areas) {
    const yHi = a.hi === null ? top : y(a.hi);
    const yLo = a.lo === null ? bottom : y(a.lo);
    const y0 = clamp(Math.min(yHi, yLo));
    const y1 = clamp(Math.max(yHi, yLo));
    if (y1 > y0) {
      out.push({
        kind: 'area',
        x: plot.x,
        y: y0,
        width: plot.width,
        height: y1 - y0,
        state: a.state,
        alpha: opacity['alert-band'],
      });
    }
  }
  for (const r of tintRects(plot, window, paint.tint)) {
    out.push({
      kind: 'tint',
      x: r.x,
      y: plot.y,
      width: r.width,
      height: plot.height,
      state: r.state,
      alpha: opacity['alert-span'],
    });
  }
  return out;
}

/** Fills `alertUnderRects` in the state colours (`ThemeColours.state`). */
export function drawAlertUnder(
  ctx: Ctx2D,
  colours: Readonly<Record<ThresholdState, string>>,
  plot: PlotRect,
  window: TimeWindow,
  y: (v: number) => number,
  paint: AlertPaint,
): void {
  const rects = alertUnderRects(plot, window, y, paint);
  if (rects.length === 0) return;
  const alpha = ctx.globalAlpha;
  for (const r of rects) {
    ctx.globalAlpha = r.alpha;
    ctx.fillStyle = colours[r.state];
    ctx.fillRect(r.x, r.y, r.width, r.height);
  }
  ctx.globalAlpha = alpha;
}
