/**
 * Colour by (T30, ADR-0056): what colours a line's strokes and fills, per view, and the value ramp.
 * `resolveColourBy` turns the stored option into the seam's `colourBy` (T30-001); `rampCoord` is a
 * value's place on the ramp along the axis scale (T30-002); `bandOf` its threshold band (T30-003);
 * `valueRampLut` the 256-texel LUT the engine samples (`dash_tokens::value_ramp_lut`, byte-equal,
 * both held to `engine/fixtures/colour-by.json`), from which Canvas 2D and the colour bar take
 * their stops (T30-005, T30-007). The same rules are `dash_scene::colour` in the engine.
 */
import type { VisOptions } from '../api/types';
import type {
  AxisSpec,
  ColourBy,
  ColourSource,
  HealthState,
  ThemeName,
  ThresholdLine,
  ThresholdState,
} from '../engine/api';
import { valueRamp } from '../styles/tokens';
import { knowsStates, type Thresholds } from './thresholds';

export type { ColourBy, ColourSource } from '../engine/api';

/** The stored option (board spec v27): absent is `auto`. */
export type ColourByOption = NonNullable<VisOptions['colourBy']>;

/** A value axis's scale (T27-006): the ramp follows it (T30-002). */
export type AxisScale =
  | { readonly kind: 'linear' }
  | { readonly kind: 'log'; readonly base: number }
  | { readonly kind: 'symlog'; readonly constant: number };

export const LINEAR: AxisScale = Object.freeze({ kind: 'linear' });

/** Whether `th` has a step beyond the base: a finite step value. */
export function hasSteps(th: Thresholds | null): boolean {
  // A band of a state that nobody here knows would have the colour of ok.
  return th !== null && knowsStates(th) && th.steps.some((s) => Number.isFinite(s.value));
}

/** The sources before forced colours (T30-001's table). */
function unforced(o: VisOptions | undefined, steps: boolean): [ColourSource, ColourSource] {
  switch (o?.colourBy ?? 'auto') {
    case 'series':
      return ['series', 'series'];
    case 'value':
      return ['value', 'value'];
    case 'thresholds': {
      const s: ColourSource = steps ? 'thresholds' : 'value';
      return [s, s];
    }
    default:
      // `auto` keeps the 2D picture (series identity) and takes the owner's default in 3D: the
      // legend's colours, each threshold's state colour above it (owner decision 2026-12-01).
      return ['series', steps ? 'seriesThresholds' : 'series'];
  }
}

/**
 * T30-001: the colour source of each view, resolved on the main thread. Under forced colours both
 * are `series` (`bandPatternsOf` then patterns the bands). It applies to the primary value axis:
 * the left one, or the right one when every axis is on the right.
 */
export function resolveColourBy(
  o: VisOptions | undefined,
  th: Thresholds | null,
  axes: readonly AxisSpec[],
  forced: boolean,
): ColourBy {
  const axis = axes.length > 0 && axes.every((a) => a.side === 'right') ? 'right' : 'left';
  if (forced) return { d2: 'series', d3: 'series', axis };
  const [d2, d3] = unforced(o, hasSteps(th));
  return { d2, d3, axis };
}

/**
 * T30-006: under forced colours, whether the strokes take the threshold bands' patterns: the 2D
 * view would be coloured by its thresholds.
 */
export function bandPatternsOf(
  o: VisOptions | undefined,
  th: Thresholds | null,
  forced: boolean,
): boolean {
  if (!forced) return false;
  const steps = hasSteps(th);
  return steps && unforced(o, steps)[0] === 'thresholds';
}

/** s(v) of `scale` (T27-006): NaN where the scale has no value (log of v ≤ 0). */
export function scaled(v: number, scale: AxisScale): number {
  switch (scale.kind) {
    case 'log':
      return v > 0 ? Math.log(v) / Math.log(scale.base) : NaN;
    case 'symlog': {
      const c = scale.constant > 0 ? scale.constant : 1;
      return Math.sign(v) * Math.log10(1 + Math.abs(v) / c);
    }
    default:
      return v;
  }
}

/**
 * T30-002: t = clamp((s(v) − s(lo)) / (s(hi) − s(lo)), 0, 1) on the axis scale; 0.5 when the
 * domain is a point; NaN for a value without one.
 */
export function rampCoord(v: number, scale: AxisScale, d: { lo: number; hi: number }): number {
  const sv = scaled(v, scale);
  if (Number.isNaN(sv)) return NaN;
  const lo = scaled(d.lo, scale);
  const hi = scaled(d.hi, scale);
  if (!(Number.isFinite(lo) && Number.isFinite(hi)) || hi === lo) return 0.5;
  return Math.min(1, Math.max(0, (sv - lo) / (hi - lo)));
}

const SEVERITY: Readonly<Record<ThresholdState, number>> = { watch: 1, degraded: 2, failing: 3 };

/**
 * T30-003: the band of `v`: the most severe step it crosses (above: v ≥ value; below: v ≤ value),
 * `ok` when none; exact at the step values.
 */
export function bandOf(
  v: number,
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
): HealthState {
  let best: ThresholdState | null = null;
  for (const l of lines) {
    if (!Number.isFinite(l.value)) continue;
    const hit = direction === 'above' ? v >= l.value : v <= l.value;
    if (hit && (best === null || SEVERITY[l.state] > SEVERITY[best])) best = l.state;
  }
  return best ?? 'ok';
}

// OKLab (Ottosson): the engine's `dash_tokens::value_ramp_lut` evaluates the same expressions in
// the same order, in f64.
const dec = (c: number): number => {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
};
const enc = (c: number): number =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

/** The OKLab [L, a, b] of an sRGB `#RRGGBB`. */
export function oklabOf(hex: string): [number, number, number] {
  const r = dec(parseInt(hex.slice(1, 3), 16));
  const g = dec(parseInt(hex.slice(3, 5), 16));
  const b = dec(parseInt(hex.slice(5, 7), 16));
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.pow(l, 1 / 3);
  const m_ = Math.pow(m, 1 / 3);
  const s_ = Math.pow(s, 1 / 3);
  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

function rgbOf(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const byte = (c: number): number => {
  const v = enc(Math.min(1, Math.max(0, c)));
  return Math.floor(Math.min(1, Math.max(0, v)) * 255 + 0.5);
};

const LUTS: Partial<Record<ThemeName, Uint8Array>> = {};

/**
 * T30-002, T30-005: the value ramp's 256 RGBA8 texels (sRGB bytes): the five `value-ramp` tokens
 * interpolated in OKLab, the texels equally spaced in cumulative OKLab distance. Cached per theme.
 */
export function valueRampLut(theme: ThemeName): Uint8Array {
  const cached = LUTS[theme];
  if (cached !== undefined) return cached;
  const labs = valueRamp[theme].map(oklabOf);
  const cum = [0];
  for (let i = 0; i + 1 < labs.length; i++) {
    const a = labs[i] ?? [0, 0, 0];
    const b = labs[i + 1] ?? [0, 0, 0];
    const d = Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2);
    cum.push((cum[i] ?? 0) + d);
  }
  const total = cum[cum.length - 1] ?? 0;
  const out = new Uint8Array(256 * 4);
  for (let k = 0; k < 256; k++) {
    const d = (total * k) / 255;
    let i = 0;
    while (i < labs.length - 2 && d > (cum[i + 1] ?? 0)) i++;
    const c0 = cum[i] ?? 0;
    const seg = (cum[i + 1] ?? 0) - c0;
    const f = Math.min(1, Math.max(0, seg <= 0 ? 0 : (d - c0) / seg));
    const a = labs[i] ?? [0, 0, 0];
    const b = labs[i + 1] ?? [0, 0, 0];
    const rgb = rgbOf(a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2]));
    out[4 * k] = byte(rgb[0]);
    out[4 * k + 1] = byte(rgb[1]);
    out[4 * k + 2] = byte(rgb[2]);
    out[4 * k + 3] = 255;
  }
  LUTS[theme] = out;
  return out;
}

const hex2 = (n: number): string => n.toString(16).padStart(2, '0');

/** The sRGB `#rrggbb` of an OKLab [L, a, b]; what no screen can show is cut to what it can. */
export function hexOfOklab([L, a, b]: readonly [number, number, number]): string {
  return `#${rgbOf(L, a, b)
    .map((c) => hex2(byte(c)))
    .join('')}`;
}

/** `lut`'s colour at t ∈ [0, 1] (the nearest texel), as `#rrggbb`; NaN is the middle. */
export function lutColour(lut: Uint8Array, t: number): string {
  const k = Math.round(Math.min(1, Math.max(0, Number.isNaN(t) ? 0.5 : t)) * 255);
  const rgb = [lut[4 * k] ?? 0, lut[4 * k + 1] ?? 0, lut[4 * k + 2] ?? 0];
  return `#${rgb.map(hex2).join('')}`;
}

/** The value ramp's colour at t ∈ [0, 1] in `theme` (`lutColour`). */
export function rampColour(theme: ThemeName, t: number): string {
  return lutColour(valueRampLut(theme), t);
}

/**
 * `n` gradient stops of the LUT, offset 0 (lo) to 1 (hi): Canvas 2D's vertical gradient (64,
 * T30-005) and the colour bar's (T30-007).
 */
export function rampGradientStops(
  theme: ThemeName,
  n: number,
): { offset: number; colour: string }[] {
  return Array.from({ length: n }, (_, j) => {
    const offset = n === 1 ? 0 : j / (n - 1);
    return { offset, colour: rampColour(theme, offset) };
  });
}

/**
 * The ramp's [lo, hi] over drawn data (T30-002's auto domain, never the camera's pin or zoom):
 * the finite minimum and maximum of `values`; undefined when none is finite.
 */
export function dataDomain(
  values: Iterable<ArrayLike<number>>,
): { lo: number; hi: number } | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  for (const vs of values) {
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i] ?? NaN;
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return lo <= hi ? { lo, hi } : undefined;
}
