/**
 * The colour scale a line frame shows (T30-007): its source, the ramp's domain or the threshold
 * bands, and what the DOM draws from it: the colour bar's gradient, bands and ticks, the hovered
 * value's caret, and the paint of a tooltip or legend swatch at a value. Shared by every renderer:
 * the bar is DOM (ADR-0056 decision 4).
 */
import type {
  AxisScale,
  FrameSummary,
  HealthState,
  ThemeName,
  ThresholdLine,
  Unit,
  VisSpec,
} from '../engine/api';
import { LABEL_HEIGHT } from '../engine/canvas2d/layout';
import { shortTexts } from '../engine/canvas2d/shortTexts';
import { tickBase, valueTicks } from '../engine/canvas2d/valueTicks';
import { StateColours } from '../theme/stateColours';
import { t } from '../i18n/t';
import { resolveAxis, toScale } from '../vis/axes';
import { bandOf, rampColour, rampCoord, type AxisScale as RampScale } from '../vis/colourBy';

/** The colour bar's ticks at most (T30-007). */
export const MAX_BAR_TICKS = 6;
/** Under this plot width the bar becomes a legend chip (T30-007). */
export const BAR_MIN_PLOT = 240;
/** The CSS gradient's stops of the value ramp. */
const CSS_STOPS = 16;

export interface ColourScale {
  readonly source: 'value' | 'thresholds';
  /** The ramp's [lo, hi] (`value`); the drawn axis's (`thresholds`). */
  readonly domain: { readonly lo: number; readonly hi: number };
  readonly lines: readonly ThresholdLine[];
  readonly direction: 'above' | 'below';
  readonly theme: ThemeName;
  readonly unit: Unit;
  /** The primary value axis's scale (T27-006): the ramp, the bands and the ticks follow it. */
  readonly scale: AxisScale;
  /**
   * The base band keeps the series colours (`seriesThresholds`, owner decision 2026-12-01): its
   * swatches are the legend's and the bar's base band is neutral.
   */
  readonly seriesBase?: boolean;
}

const LINEAR: AxisScale = Object.freeze({ kind: 'linear' });

/** The primary axis's scale of `spec` (`colourBy.axis`'s side); linear when it has none. */
function scaleOf(spec: VisSpec): AxisScale {
  if (spec.kind !== 'line') return LINEAR;
  const side = spec.colourBy?.axis ?? 'left';
  return spec.axes?.find((a) => a.side === side)?.scale ?? LINEAR;
}

/** `scale` as the ramp reads it (`vis/colourBy.ts` `rampCoord`). */
function rampScale(scale: AxisScale): RampScale {
  return scale.kind === 'symlog' ? { kind: 'symlog', constant: scale.linearThreshold } : scale;
}

/**
 * The scale of `spec` in view `view` (its resolved source, T30-001), or null: series colours,
 * forced colours (T30-006), no drawn axis. `auto` is the axis's last auto domain (the ramp's
 * default, never the pin).
 */
export function colourScaleOf(
  spec: VisSpec,
  view: '2d' | '3d',
  summary: FrameSummary | null,
  auto: { readonly min: number; readonly max: number } | null,
  theme: ThemeName,
): ColourScale | null {
  if (spec.kind !== 'line' || spec.colourBy === undefined || spec.bandPatterns === true) {
    return null;
  }
  const axis = summary?.valueAxis ?? null;
  if (axis === null) return null;
  const lines = (spec.thresholds ?? []).filter((l) => Number.isFinite(l.value));
  const src = view === '2d' ? spec.colourBy.d2 : spec.colourBy.d3;
  const direction = spec.thresholdDirection ?? 'above';
  const base = { lines, direction, theme, unit: spec.unit, scale: scaleOf(spec) } as const;
  if ((src === 'thresholds' || src === 'seriesThresholds') && lines.length > 0) {
    return {
      ...base,
      source: 'thresholds',
      domain: { lo: axis.min, hi: axis.max },
      ...(src === 'seriesThresholds' ? { seriesBase: true } : {}),
    };
  }
  if (src === 'series' || src === 'seriesThresholds') return null;
  const a = auto ?? { min: axis.min, max: axis.max };
  return { ...base, source: 'value', domain: spec.colourDomain ?? { lo: a.min, hi: a.max } };
}

/** A swatch's paint at a value (T30-007): the ramp's colour, or the band's state and name. */
export type SwatchPaint =
  | { readonly kind: 'colour'; readonly colour: string }
  | { readonly kind: 'state'; readonly state: HealthState; readonly text: string };

/** The band name of `v` ("◐ Watch ≥ 80 ms"; "● OK" below every step). */
export function bandText(s: ColourScale, v: number): { state: HealthState; text: string } {
  const state = bandOf(v, s.lines, s.direction);
  const e = StateColours[state];
  // The crossed step of that state furthest along the direction names the band.
  const steps = s.lines.filter(
    (l) => l.state === state && (s.direction === 'above' ? v >= l.value : v <= l.value),
  );
  const step = steps.sort((a, b) =>
    s.direction === 'above' ? b.value - a.value : a.value - b.value,
  )[0];
  const text =
    step === undefined ? `${e.glyph} ${t(e.label)}` : `${e.glyph} ${t(e.label)} ${step.label}`;
  return { state, text };
}

/** The paint of a swatch for value `v`; null for no finite value. */
export function swatchPaint(s: ColourScale | null, v: number | null): SwatchPaint | null {
  if (s === null || v === null || !Number.isFinite(v)) return null;
  if (s.source === 'thresholds') {
    const band = bandText(s, v);
    // The base band in the series colours: the legend's swatch.
    if (s.seriesBase === true && band.state === 'ok') return null;
    return { kind: 'state', ...band };
  }
  const t = rampCoord(v, rampScale(s.scale), s.domain);
  return Number.isNaN(t) ? null : { kind: 'colour', colour: rampColour(s.theme, t) };
}

/** A tick of the bar: its value's place from the bottom (0) to the top (1), and its label. */
export interface BarTick {
  readonly value: number;
  readonly at: number;
  readonly label: string;
}

/** A band of the bar: from `from` to `to` (0 bottom, 1 top), its state and glyph. */
export interface BarBand {
  readonly state: HealthState;
  readonly from: number;
  readonly to: number;
  readonly glyph: string;
  /** The base band in the series colours (`seriesThresholds`): drawn neutral, without a glyph. */
  readonly series?: boolean;
}

export interface BarModel {
  readonly source: 'value' | 'thresholds';
  /** The value ramp's CSS gradient (to top in OKLab); null for bands. */
  readonly gradient: string | null;
  readonly bands: readonly BarBand[];
  readonly ticks: readonly BarTick[];
  /** The unit, drawn on top; null for none. */
  readonly unit: string | null;
  /** The legend chip's text (a narrow plot). */
  readonly chip: string;
}

/** A value's place on the bar (0 bottom, 1 top), on the axis scale; NaN where it has none. */
export function barAt(s: ColourScale, v: number): number {
  if (s.source === 'value') return rampCoord(v, rampScale(s.scale), s.domain);
  const at = toScale(v, s.scale);
  const lo = toScale(s.domain.lo, s.scale);
  const span = toScale(s.domain.hi, s.scale) - lo;
  if (Number.isNaN(at)) return NaN;
  return span > 0 ? Math.min(1, Math.max(0, (at - lo) / span)) : 0.5;
}

/**
 * The ticks of [lo, hi] on `scale`, a plot `height` px high: the axis's own (`resolveAxis` over
 * exactly that range: decades on log, 0 and ±c·10^k on symlog); linear ones on a log range that
 * is not positive.
 */
function barTicks(s: ColourScale, lo: number, hi: number, height: number): readonly number[] {
  const scale = s.scale.kind === 'log' && !(lo > 0 && hi > lo) ? LINEAR : s.scale;
  const range = { min: lo, max: hi };
  if (scale.kind !== 'linear') {
    return resolveAxis({
      spec: { side: 'left', scale },
      pin: range,
      extent: range,
      positive: range,
      height,
      labelHeight: LABEL_HEIGHT,
      base: tickBase(s.unit),
    }).ticks;
  }
  const vt = valueTicks(lo, hi, height, LABEL_HEIGHT, tickBase(s.unit));
  const tol = 1e-9 * Math.max(1, Math.abs(hi - lo));
  return vt.ticks.filter((v) => v >= lo - tol && v <= hi + tol);
}

/** The room the unit takes at the top of the tick column, CSS px: no tick is drawn there. */
const UNIT_ROOM = LABEL_HEIGHT + 2;

/** At most `n` of `xs`, evenly thinned, the first kept. */
function thin<T>(xs: readonly T[], n: number): T[] {
  if (xs.length <= n) return [...xs];
  const step = Math.ceil(xs.length / n);
  return xs.filter((_, k) => k % step === 0);
}

/** `values` as ticks of the bar. */
function ticksAt(s: ColourScale, values: readonly number[]): BarTick[] {
  const labels = shortTexts(values, s.unit);
  return values.map((v, k) => ({ value: v, at: barAt(s, v), label: labels[k] ?? '' }));
}

/** The colour bar of `s` at a plot height of `height` CSS px (T30-007). */
export function barModel(s: ColourScale, height: number, unitLabel: string | null): BarModel {
  const { lo, hi } = s.domain;
  if (s.source === 'value') {
    const [from = '', to = ''] = shortTexts([lo, hi], s.unit);
    const inside = barTicks(s, Math.min(lo, hi), Math.max(lo, hi), Math.max(1, height));
    const stops = Array.from({ length: CSS_STOPS }, (_, j) => {
      const f = j / (CSS_STOPS - 1);
      return `${rampColour(s.theme, f)} ${String(Math.round(f * 1000) / 10)}%`;
    });
    return {
      source: 'value',
      gradient: `linear-gradient(to top in oklab, ${stops.join(', ')})`,
      bands: [],
      ticks: ticksAt(s, thin(inside, MAX_BAR_TICKS))
        .filter((k) => Number.isFinite(k.at))
        .filter((k) => unitLabel === null || (1 - k.at) * height >= UNIT_ROOM),
      unit: unitLabel,
      chip: t('chart.colourBar.valueChip', {
        lo: from,
        hi: to,
      }),
    };
  }
  // The bands at the plot's rows: cut at each step inside the drawn domain.
  const cuts = [...new Set(s.lines.map((l) => l.value).filter((v) => v > lo && v < hi))].sort(
    (a, b) => a - b,
  );
  const edges = [lo, ...cuts, hi];
  const bands: BarBand[] = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const a = edges[k] ?? lo;
    const b = edges[k + 1] ?? hi;
    const state = bandOf((a + b) / 2, s.lines, s.direction);
    const series = s.seriesBase === true && state === 'ok';
    bands.push({
      state,
      from: barAt(s, a),
      to: barAt(s, b),
      glyph: series ? '' : StateColours[state].glyph,
      ...(series ? { series } : {}),
    });
  }
  return {
    source: 'thresholds',
    gradient: null,
    bands,
    ticks: ticksAt(s, thin(cuts, MAX_BAR_TICKS)).filter(
      (k) => unitLabel === null || (1 - k.at) * height >= UNIT_ROOM,
    ),
    unit: unitLabel,
    chip: t('chart.colourBar.bandsChip', { n: s.lines.length + 1 }),
  };
}

/** Whether two scales draw the same bar (T30-004: equal ends do not crossfade). */
export function sameScale(a: ColourScale | null, b: ColourScale | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.source === b.source &&
    (a.seriesBase ?? false) === (b.seriesBase ?? false) &&
    a.domain.lo === b.domain.lo &&
    a.domain.hi === b.domain.hi &&
    a.theme === b.theme
  );
}
