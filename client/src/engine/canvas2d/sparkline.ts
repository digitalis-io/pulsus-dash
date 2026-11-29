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
import type { Ctx2D } from './ctx';
import { withAlpha } from './palette';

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
 * when given), or null when it drew nothing.
 */
export function drawSparkline(
  ctx: Ctx2D,
  w: TimeWindow,
  s: SeriesFrame,
  r: PlotRect,
  colour: string,
  range: ValueRange | null = null,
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
  const bottom = r.y + 0.75 * r.height;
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
  fade.addColorStop(0, withAlpha(colour, opacity.area));
  fade.addColorStop(1, withAlpha(colour, 0));
  path();
  ctx.lineTo(x(last[0]), floor);
  ctx.lineTo(x(first[0]), floor);
  ctx.closePath();
  ctx.fillStyle = fade;
  ctx.fill();
  ctx.strokeStyle = colour;
  ctx.lineWidth = size['chart-line'];
  ctx.lineJoin = 'round';
  path();
  ctx.stroke();
  ctx.restore();
  return own;
}
