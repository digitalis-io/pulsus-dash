/**
 * The stat sparkline (§4.3; #282 Part 2a §4.4): the first series' finite points inside the window in
 * the rect `r`, joined across absent and non-finite ones (a trend glyph), x across the whole width;
 * their max is a line width under the rect's top and their min three quarters down (the band's
 * middle when they are equal), in the series colour. Under the line, an area from the first to the
 * last point, closed straight down to the rect's bottom at each end, fades from `opacity.area` to
 * clear. One point in the window is a dot without an area (whatever lies past its ends).
 *
 * The refresh follow (after #398): the line runs on to the nearest finite sample past each end of
 * the window, clipped to `r`, so a point gliding in enters along its segment instead of popping in
 * when it crosses the edge; and the value range can be given (`range`, the stat motion's eased one)
 * instead of the points' own.
 */
import type { SeriesFrame } from '../../data/frames';
import { opacity, size } from '../../styles/tokens';
import type { PlotRect, TimeWindow, ValueRange } from '../api';
import { lighten } from './barFill';
import type { Ctx2D } from './ctx';
import { withAlpha } from './palette';

/** A rich sparkline's area at its top. */
const RICH_AREA = 0.42;

/** The finite values of `s` at times inside the window. */
export function finiteInWindow(s: SeriesFrame, w: TimeWindow): number {
  let n = 0;
  s.timestamps.forEach((t, k) => {
    if (t >= w.fromMs && t <= w.toMs && Number.isFinite(s.values[k] ?? NaN)) n += 1;
  });
  return n;
}

/** The min and max of the finite values of `s` inside the window; null with none. */
export function sparkRange(s: SeriesFrame, w: TimeWindow): ValueRange | null {
  let min = Infinity;
  let max = -Infinity;
  s.timestamps.forEach((t, k) => {
    const v = s.values[k] ?? NaN;
    if (!Number.isFinite(v) || t < w.fromMs || t > w.toMs) return;
    if (v < min) min = v;
    if (v > max) max = v;
  });
  return min <= max ? { min, max } : null;
}

/**
 * Draws the sparkline of `s` in `r` through window `w` and returns the value range it used (`range`
 * when given), or null when it drew nothing. `rich` (a stat's, T22 §4.2): a heavier line that
 * brightens towards now, over a deeper area, with a lit dot on the newest point in the window. The line
 * stays above `lowest` (a text under it); its area doesn't.
 */
export function drawSparkline(
  ctx: Ctx2D,
  w: TimeWindow,
  s: SeriesFrame,
  r: PlotRect,
  colour: string,
  range: ValueRange | null = null,
  rich = false,
  area = RICH_AREA,
  lowest = Infinity,
): ValueRange | null {
  const pts: [number, number][] = [];
  /** The nearest finite sample before the window and after it. */
  let before: [number, number] | null = null;
  let after: [number, number] | null = null;
  for (let k = 0; k < s.timestamps.length; k++) {
    const t = s.timestamps[k] ?? NaN;
    const v = s.values[k] ?? NaN;
    if (!Number.isFinite(v)) continue;
    if (t < w.fromMs) before = [t, v];
    else if (t > w.toMs) after ??= [t, v];
    else pts.push([t, v]);
  }
  const own = range ?? sparkRange(s, w);
  const [p0] = pts;
  if (p0 === undefined || own === null) return null;
  const { min, max } = own;
  const x = (t: number): number => r.x + ((t - w.fromMs) / (w.toMs - w.fromMs)) * r.width;
  const top = r.y + size['chart-line'];
  const bottom = Math.max(top, Math.min(r.y + 0.75 * r.height, lowest));
  const y = (v: number): number =>
    max === min ? (top + bottom) / 2 : bottom - ((v - min) / (max - min)) * (bottom - top);
  if (pts.length === 1) {
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.arc(x(p0[0]), y(p0[1]), size['chart-line'], 0, 2 * Math.PI);
    ctx.fill();
    return own;
  }
  const line: [number, number][] = [
    ...(before === null ? [] : [before]),
    ...pts,
    ...(after === null ? [] : [after]),
  ];
  const first = line[0] ?? p0;
  const last = line[line.length - 1] ?? p0;
  const path = (): void => {
    ctx.beginPath();
    line.forEach(([t, v], k) => {
      if (k === 0) ctx.moveTo(x(t), y(v));
      else ctx.lineTo(x(t), y(v));
    });
  };
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.width, r.height);
  ctx.clip();
  const floor = r.y + r.height;
  const fade = ctx.createLinearGradient(0, r.y, 0, floor);
  fade.addColorStop(0, withAlpha(colour, rich ? area : opacity.area));
  if (rich) fade.addColorStop(0.55, withAlpha(colour, area * 0.4));
  fade.addColorStop(1, withAlpha(colour, 0));
  path();
  ctx.lineTo(x(last[0]), floor);
  ctx.lineTo(x(first[0]), floor);
  ctx.closePath();
  ctx.fillStyle = fade;
  ctx.fill();
  ctx.lineJoin = 'round';
  if (rich) {
    // A faint wide pass lifts the line off the area; a dense line would only blur in it.
    if (pts.length * 4 <= r.width) {
      ctx.strokeStyle = withAlpha(colour, 0.22);
      ctx.lineWidth = size['chart-line'] * 4;
      path();
      ctx.stroke();
    }
    const run = ctx.createLinearGradient(r.x, 0, r.x + r.width, 0);
    run.addColorStop(0, withAlpha(colour, 0.6));
    run.addColorStop(0.6, colour);
    run.addColorStop(1, lighten(colour, 0.3));
    ctx.strokeStyle = run;
    ctx.lineWidth = size['chart-line'] * (pts.length <= r.width ? 1.4 : 1);
  } else {
    ctx.strokeStyle = colour;
    ctx.lineWidth = size['chart-line'];
  }
  path();
  ctx.stroke();
  ctx.restore();
  const now = pts[pts.length - 1];
  const at = now === undefined ? NaN : y(now[1]);
  // Outside the line's clip: at the top of its range the dot would be cut in half. None when the
  // newest point itself is off a fixed range.
  if (rich && now !== undefined && at >= r.y && at <= floor) {
    ctx.save();
    const dot = size['chart-line'] * 1.8;
    const cx = Math.min(x(now[0]), r.x + r.width - dot * 2.2);
    const cy = at;
    const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, dot * 4);
    halo.addColorStop(0, withAlpha(colour, 0.55));
    halo.addColorStop(1, withAlpha(colour, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, dot * 4, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = lighten(colour, 0.45);
    ctx.beginPath();
    ctx.arc(cx, cy, dot, 0, 2 * Math.PI);
    ctx.fill();
    ctx.restore();
  }
  return own;
}
