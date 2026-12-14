/**
 * The value axis as drawn, both ways (#673 §3.4; VIZ-059, ALR-095): a value's y on the plot and a
 * y's value, through the axis's scale (`toScale`, T27-006) over the summary's drawn domain
 * (`valueAxis`, data units), so a DOM handle sits exactly on the line the renderer drew. A value
 * off the axis has no y (the caller pins it at the edge); a y off the plot is clamped to the axis.
 *
 * `snap` is for the pointer only: to the power of ten below a hundredth of the span. Keys step by
 * exactly 1 % of the span (10 % with Shift), clamped to the axis, with only float noise removed
 * (`stepValue`): ↑ on 0–3 from 1.5 is 1.53, never snapped to 1.5 or 1.6.
 */
import type { AxisScale, FrameSummary } from '../engine/api';
import { toScale } from '../vis/axes';

/** The inverse of `toScale`. */
function fromScale(u: number, s: AxisScale): number {
  switch (s.kind) {
    case 'linear':
      return u;
    case 'log':
      return s.base === 10 ? 10 ** u : 2 ** u;
    case 'symlog': {
      const v = s.linearThreshold * (10 ** Math.abs(u) - 1);
      return u < 0 ? -v : v;
    }
  }
}

/** CSS px of a number (CSSOM placement, T01-010). */
export const px = (n: number): string => `${String(n)}px`;

/** Float noise off: 15 significant digits. */
const clean = (x: number): number => Number(x.toPrecision(15));

/** The y of `v` on the plot; null when the summary has no value axis or `v` is off it. */
export function valueToY(v: number, s: FrameSummary, scale: AxisScale): number | null {
  const a = s.valueAxis;
  if (a === null || !(v >= a.min && v <= a.max)) return null;
  const lo = toScale(a.min, scale);
  const hi = toScale(a.max, scale);
  const u = toScale(v, scale);
  if (!Number.isFinite(u) || !Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const { y, height } = s.plot;
  if (hi === lo) return y + height / 2;
  return y + height * (1 - (u - lo) / (hi - lo));
}

/** The value at `y`, clamped to the axis; NaN without a value axis. */
export function yToValue(y: number, s: FrameSummary, scale: AxisScale): number {
  const a = s.valueAxis;
  if (a === null) return NaN;
  const { y: top, height } = s.plot;
  const f = height > 0 ? 1 - (y - top) / height : 0.5;
  if (f <= 0) return a.min;
  if (f >= 1) return a.max;
  const lo = toScale(a.min, scale);
  const hi = toScale(a.max, scale);
  const v = fromScale(lo + f * (hi - lo), scale);
  return Math.min(a.max, Math.max(a.min, v));
}

/** `v` rounded to 10^⌊log₁₀(span / 100)⌋ (pointer only). */
export function snap(v: number, span: number): number {
  if (!(span > 0) || !Number.isFinite(v)) return v;
  const q = 10 ** Math.floor(Math.log10(span / 100));
  return clean(Math.round(v / q) * q);
}

/** One key step: `v` ± 1 % of `span` (Shift: 10 %), clamped to [min, max]. */
export function stepValue(
  v: number,
  span: number,
  dir: 1 | -1,
  big: boolean,
  min = -Infinity,
  max = Infinity,
): number {
  const x = v + dir * span * (big ? 0.1 : 0.01);
  return clean(Math.min(max, Math.max(min, x)));
}

/**
 * The x of time `t` on the summary's plot, clamped to it; 0 without a summary or a window (#526
 * part B: the backtest's lanes and a board panel's alert lanes).
 */
export function timeToX(summary: FrameSummary | null, t: number): number {
  if (summary === null || !(summary.toMs > summary.fromMs)) return 0;
  const c = Math.min(Math.max(t, summary.fromMs), summary.toMs);
  return (
    summary.plot.x + ((c - summary.fromMs) / (summary.toMs - summary.fromMs)) * summary.plot.width
  );
}
