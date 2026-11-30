/**
 * Value axes (T27-006, T27-010; #408, T27 I-4): the left and right axes of a line, each with its
 * scale (linear, log 2 or 10, symlog), soft and hard limits, label, decimals and placement. The
 * engine's `dash_axes::scale` is the same algorithm, operation for operation in f64, on the same
 * fixture (`engine/fixtures/axes.json`; the logarithms are each runtime's own, so scale positions
 * agree within 1e-12, and every domain end, tick and label exactly).
 *
 * An axis model holds its domain twice: in data units (`min`, `max`: what the summary, the pin and
 * the tick labels speak) and in scale units (`lo`, `hi`: where marks are drawn). The series are
 * drawn in the left axis's scale units, the plot units (`plotUnits`): a left-bound series at
 * `toScale(v)`, a right-bound one mapped from the right axis's scale units onto the left's, so one
 * linear y mapping draws every mark (the line, the fill, the shapes, the hover) on both renderers.
 *
 * - **Linear**: today's ticks (`valueTicks`) over [min(0, data min), data max]; soft limits widen
 *   that extent only; a hard limit fixes its end (the other stays nice) and the ticks are those
 *   inside, as for the pin.
 * - **Log** (base 2 or 10): values ≤ 0 have no position (not drawn; counted as "N ≤ 0 not shown");
 *   the auto domain is the whole powers around the positive data, [b^k0, b^k1] with k1 > k0 (soft
 *   limits widen it); ticks at whole exponents, every m-th one (by k mod m) for the smallest m whose
 *   labels clear a label line and 2 px.
 * - **Symlog** (base 10, threshold c > 0): sign(v)·log₁₀(1 + |v|/c); candidate ticks 0 and ±c·10^k
 *   (k ≥ 0), the auto domain [min(0, data min), data max] widened out to the nearest of them; ticks
 *   0 (when inside) and, outward from it on each side, each candidate that clears the last one kept.
 *
 * The #93 pin (data units) wins over every limit for the session; a pin a log axis cannot show (min
 * ≤ 0) is ignored.
 */
import type { AxisScale, AxisSpec, TimeWindow, ValueRange } from '../engine/api';
import { pow10, tickY, valueTicks } from '../engine/canvas2d/valueTicks';

export const LINEAR: AxisScale = Object.freeze({ kind: 'linear' });

/** The most candidate exponents an axis considers on each side (bounded loops). */
const MAX_EXP = 400;

/** The scale position of `v`: NaN where the scale has none (≤ 0 on log). */
export function toScale(v: number, s: AxisScale): number {
  switch (s.kind) {
    case 'linear':
      return v;
    case 'log':
      if (!(v > 0)) return NaN;
      return s.base === 10 ? Math.log10(v) : Math.log2(v);
    case 'symlog': {
      if (v === 0 || Number.isNaN(v)) return v;
      const u = Math.log10(1 + Math.abs(v) / s.linearThreshold);
      return v < 0 ? -u : u;
    }
  }
}

/** b^k for a whole k, as both engines compute it: `pow10` for 10, exact doubling for 2. */
export function powScale(base: 2 | 10, k: number): number {
  if (base === 10) return pow10(k);
  let x = 1;
  if (k >= 0) for (let i = 0; i < k && x < Infinity; i++) x *= 2;
  else for (let i = 0; i < -k && x > 0; i++) x /= 2;
  return x;
}

/** The largest whole k with b^k ≤ v (v > 0, finite). */
function floorExp(v: number, base: 2 | 10): number {
  let k = Math.floor(base === 10 ? Math.log10(v) : Math.log2(v));
  while (powScale(base, k) > v) k -= 1;
  while (powScale(base, k + 1) <= v) k += 1;
  return k;
}

/** The smallest whole k with b^k ≥ v (v > 0, finite). */
function ceilExp(v: number, base: 2 | 10): number {
  let k = Math.ceil(base === 10 ? Math.log10(v) : Math.log2(v));
  while (powScale(base, k) < v) k += 1;
  while (powScale(base, k - 1) >= v) k -= 1;
  return k;
}

/** An axis laid out on a plot `height` px high. */
export interface AxisModel {
  readonly scale: AxisScale;
  /** The domain in data units. */
  readonly min: number;
  readonly max: number;
  /** The domain in scale units, lo < hi. */
  readonly lo: number;
  readonly hi: number;
  /** The ticks in data units and their scale positions. */
  readonly ticks: readonly number[];
  readonly at: readonly number[];
  /** A hard limit or the pin fixes an end: the marks are clipped to the plot. */
  readonly fixed: boolean;
}

/** What `resolveAxis` reads. */
export interface AxisInput {
  /** The stored axis; null = none (a linear auto axis). */
  readonly spec: AxisSpec | null;
  /** The #93 pin in data units (the left axis only); null = none. */
  readonly pin: ValueRange | null;
  /** The finite extent of the axis's drawn values (and the left axis's thresholds); null = none. */
  readonly extent: ValueRange | null;
  /** The smallest and largest drawn value > 0 (log); null = none. */
  readonly positive: ValueRange | null;
  readonly height: number;
  readonly labelHeight: number;
  readonly base: 1000 | 1024;
}

/** Whether two scale positions are a label line and 2 px apart on the plot. */
function clear(a: number, b: number, lo: number, hi: number, input: AxisInput): boolean {
  const y0 = tickY(a, lo, hi, 0, input.height);
  const y1 = tickY(b, lo, hi, 0, input.height);
  return Math.abs(y0 - y1) >= input.labelHeight + 2;
}

/** A linear axis over exactly [min, max]: that range's ticks inside it (the pin's rule). */
function fixedLinear(min: number, max: number, input: AxisInput): AxisModel {
  const tol = 1e-9 * (max - min);
  const ticks = valueTicks(min, max, input.height, input.labelHeight, input.base).ticks.filter(
    (t) => t >= min - tol && t <= max + tol,
  );
  return { scale: LINEAR, min, max, lo: min, hi: max, ticks, at: ticks, fixed: true };
}

/** The linear axis (see the module comment). */
function linearAxis(input: AxisInput): AxisModel {
  const s = input.spec;
  if (input.pin !== null) return fixedLinear(input.pin.min, input.pin.max, input);
  let lo = Math.min(0, input.extent?.min ?? 0);
  let hi = input.extent?.max ?? 0;
  if (s !== null && s.softMin !== null) lo = Math.min(lo, s.softMin);
  if (s !== null && s.softMax !== null) hi = Math.max(hi, s.softMax);
  const hardMin = s?.min ?? null;
  const hardMax = s?.max ?? null;
  if (hardMin !== null) lo = hardMin;
  if (hardMax !== null) hi = hardMax;
  const vt = valueTicks(lo, hi, input.height, input.labelHeight, input.base);
  if (hardMin === null && hardMax === null) {
    return {
      scale: LINEAR,
      min: vt.min,
      max: vt.max,
      lo: vt.min,
      hi: vt.max,
      ticks: vt.ticks,
      at: vt.ticks,
      fixed: false,
    };
  }
  return fixedLinear(hardMin ?? vt.min, hardMax ?? vt.max, input);
}

/** `v` when it is a usable log limit (> 0), else null. */
const logLimit = (v: number | null | undefined): number | null =>
  v === null || v === undefined || !(v > 0) ? null : v;

/** The log axis (see the module comment). */
function logAxis(
  input: AxisInput,
  scale: { readonly kind: 'log'; readonly base: 2 | 10 },
): AxisModel {
  const b = scale.base;
  const s = input.spec;
  let pmin = input.positive?.min ?? null;
  let pmax = input.positive?.max ?? null;
  const smin = logLimit(s?.softMin);
  const smax = logLimit(s?.softMax);
  if (smin !== null) pmin = pmin === null ? smin : Math.min(pmin, smin);
  if (smax !== null) pmax = pmax === null ? smax : Math.max(pmax, smax);
  const first = pmin ?? pmax ?? 1;
  const k0 = floorExp(first, b);
  let k1 = ceilExp(pmax ?? first, b);
  if (k1 <= k0) k1 = k0 + 1;
  const pin = input.pin !== null && input.pin.min > 0 ? input.pin : null;
  let min = powScale(b, k0);
  let max = powScale(b, k1);
  let lo = k0;
  let hi = k1;
  let fixed = false;
  const hardMin = pin === null ? logLimit(s?.min) : pin.min;
  const hardMax = pin === null ? logLimit(s?.max) : pin.max;
  if (hardMin !== null) {
    min = hardMin;
    lo = toScale(min, scale);
    fixed = true;
  }
  if (hardMax !== null) {
    max = hardMax;
    hi = toScale(max, scale);
    fixed = true;
  }
  // Whole exponents inside [min, max].
  const fMin = floorExp(min, b);
  const kFirst = powScale(b, fMin) < min ? fMin + 1 : fMin;
  const kLast = floorExp(max, b);
  const ks: number[] = [];
  for (let k = kFirst; k <= kLast && ks.length <= 2 * MAX_EXP; k++) ks.push(k);
  let kept = ks;
  for (let m = 1; m <= Math.max(1, ks.length); m++) {
    kept = ks.filter((k) => ((k % m) + m) % m === 0);
    const fits = kept.every((k, i) => i === 0 || clear(kept[i - 1] ?? NaN, k, lo, hi, input));
    if (fits) break;
  }
  return {
    scale,
    min,
    max,
    lo,
    hi,
    ticks: kept.map((k) => powScale(b, k)),
    at: kept,
    fixed,
  };
}

/** The symlog candidate outward of `x`: 0, or ±(the smallest c·10^k ≥ |x|, k ≥ 0). */
function symlogOut(x: number, c: number): number {
  if (x === 0) return 0;
  const a = Math.abs(x);
  let k = 0;
  while (c * pow10(k) < a && k < MAX_EXP) k += 1;
  const v = c * pow10(k);
  return x < 0 ? -v : v;
}

/** The symlog axis (see the module comment). */
function symlogAxis(
  input: AxisInput,
  scale: { readonly kind: 'symlog'; readonly linearThreshold: number },
): AxisModel {
  const c = scale.linearThreshold;
  const s = input.spec;
  let min: number;
  let max: number;
  let fixed: boolean;
  if (input.pin !== null) {
    min = input.pin.min;
    max = input.pin.max;
    fixed = true;
  } else {
    let lo = Math.min(0, input.extent?.min ?? 0);
    let hi = input.extent?.max ?? 0;
    if (s !== null && s.softMin !== null) lo = Math.min(lo, s.softMin);
    if (s !== null && s.softMax !== null) hi = Math.max(hi, s.softMax);
    min = symlogOut(lo, c);
    max = symlogOut(hi, c);
    if (!(max > min)) max = min + c;
    const hardMin = s?.min ?? null;
    const hardMax = s?.max ?? null;
    if (hardMin !== null) min = hardMin;
    if (hardMax !== null) max = hardMax;
    fixed = hardMin !== null || hardMax !== null;
  }
  const lo = toScale(min, scale);
  const hi = toScale(max, scale);
  const at = (v: number): number => toScale(v, scale);
  const zero = min <= 0 && max >= 0;
  // Outward from 0 on each side: each candidate inside the domain that clears the last one kept.
  const side = (sign: 1 | -1): number[] => {
    const out: number[] = [];
    let last: number | null = zero ? 0 : null;
    for (let k = 0; k <= MAX_EXP; k++) {
      const v = sign * c * pow10(k);
      if (sign > 0 ? v > max : v < min) break;
      if (sign > 0 ? v < min : v > max) continue;
      if (last === null || clear(at(last), at(v), lo, hi, input)) {
        out.push(v);
        last = v;
      }
    }
    return out;
  };
  const ticks = [...side(-1).reverse(), ...(zero ? [0] : []), ...side(1)];
  return { scale, min, max, lo, hi, ticks, at: ticks.map(at), fixed };
}

/** The axis of `input` (see the module comment). */
export function resolveAxis(input: AxisInput): AxisModel {
  const scale = input.spec?.scale ?? LINEAR;
  switch (scale.kind) {
    case 'linear':
      return linearAxis(input);
    case 'log':
      return logAxis(input, scale);
    case 'symlog':
      return symlogAxis(input, scale);
  }
}

/** The plot units of `v` on a series of `axis`, drawn on `left` (see the module comment). */
export function plotUnits(v: number, axis: AxisModel, left: AxisModel): number {
  const u = toScale(v, axis.scale);
  if (axis === left) return u;
  return left.lo + ((u - axis.lo) * (left.hi - left.lo)) / (axis.hi - axis.lo);
}

/** What an axis does not show (T27-006): values ≤ 0 on log, values outside a fixed range. */
export interface Exclusions {
  readonly nonPositive: number;
  readonly outside: number;
}

/**
 * The finite drawn values of `series` inside the window that `axis` does not show: ≤ 0 on a log
 * axis; outside [min, max] on an axis a hard limit fixes (`pinned`: the pin fixes it, and nothing
 * is counted outside it).
 */
export function axisExclusions(
  series: readonly { readonly ts: Float64Array; readonly vs: Float64Array }[],
  w: TimeWindow,
  axis: AxisModel,
  pinned = false,
): Exclusions {
  let nonPositive = 0;
  let outside = 0;
  const log = axis.scale.kind === 'log';
  const fixed = axis.fixed && !pinned;
  for (const s of series) {
    const n = Math.min(s.ts.length, s.vs.length);
    for (let k = 0; k < n; k++) {
      const t = s.ts[k] ?? NaN;
      const v = s.vs[k] ?? NaN;
      if (!(t >= w.fromMs && t <= w.toMs) || !Number.isFinite(v)) continue;
      if (log && !(v > 0)) nonPositive += 1;
      else if (fixed && (v < axis.min || v > axis.max)) outside += 1;
    }
  }
  return { nonPositive, outside };
}
