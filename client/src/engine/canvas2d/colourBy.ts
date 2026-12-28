/**
 * Colour by in Canvas 2D (T30-004 to T30-006, ADR-0056): the 2D view's source of a line spec as
 * the plot draws it. `value` strokes with one vertical gradient of 64 LUT stops from the domain's
 * low row to its high row (exact: 2D y is linear in s(v)); `thresholds` clips each band's strip and
 * strokes it in its state colour (the base in `ok`); under forced colours (`bandPatterns`) each
 * band keeps the series colour in its pattern. Fills take the same paint with their alpha profile.
 */
import type {
  FillStyle,
  HealthState,
  PlotRect,
  ThresholdLine,
  ThresholdState,
  VisSpec,
} from '../api';
import { lutColour } from '../../vis/colourBy';
import type { Ctx2D } from './ctx';
import type { ThemeColours } from './palette';
import { withAlpha } from './palette';
import {
  fillGradient,
  fillPaint,
  fillReach,
  schemeBands,
  schemePieces,
  tracePolys,
  type SeriesFill,
} from './fill';
import { thresholdDirectionOf, thresholdsOf } from './thresholdMark';

/** Canvas 2D's gradient stops (T30-005). */
export const RAMP_STOPS = 64;
/** The strips a styled mark (dash, dot, bar, point) is cut into under `value`. */
const VALUE_STRIPS = 32;

/** A horizontal strip of the plot, CSS px top to bottom, and its band's state. */
export interface ColourBand {
  readonly y0: number;
  readonly y1: number;
  readonly state: HealthState;
}

/** How the 2D view colours a line's primary axis (T30-001 `d2`). */
export type Colouring =
  | { readonly kind: 'series' }
  | {
      readonly kind: 'value';
      /** The CSS rows of the domain's low and high values. */
      readonly lo: number;
      readonly hi: number;
      readonly lut: Uint8Array;
    }
  | { readonly kind: 'thresholds'; readonly bands: readonly ColourBand[] }
  /** Forced colours: series colours, each band in its pattern (T30-006). */
  | { readonly kind: 'patterns'; readonly bands: readonly ColourBand[] };

/** A band's stroke pattern under forced colours (T30-006): base solid, watch [8, 4], degraded [4, 4], failing dots. */
export const BAND_DASH: Readonly<Record<HealthState, readonly number[]>> = Object.freeze({
  ok: [],
  unknown: [],
  watch: [8, 4],
  degraded: [4, 4],
  failing: [0, 4],
});

const SERIES: Colouring = Object.freeze({ kind: 'series' });

function bandsOf(
  lines: readonly ThresholdLine[],
  spec: VisSpec,
  plot: PlotRect,
  drawn: { readonly min: number; readonly max: number },
): ColourBand[] {
  return schemeBands(lines, thresholdDirectionOf(spec), plot, drawn).map((b) => ({
    y0: b.y0,
    y1: b.y1,
    state: b.state ?? 'ok',
  }));
}

/**
 * A line on modelled axes (T27-006): its threshold lines in the primary axis's scale units, and the
 * CSS row of a primary-axis data value.
 */
export interface ScaledAxis {
  readonly lines: readonly ThresholdLine[];
  readonly row: (v: number) => number;
}

/**
 * The 2D colouring of `spec` on `plot`: `drawn` is the axis as drawn (a pin included; in scale
 * units on modelled axes), `auto` its auto domain in data units, the ramp's default (T30-002:
 * never the camera's pin or zoom), and `scaled` the modelled axes' lines and rows (a log or symlog
 * axis: the ramp follows its scale, T30-002).
 */
export function colouringOf(
  spec: VisSpec,
  plot: PlotRect,
  drawn: { readonly min: number; readonly max: number },
  auto: { readonly min: number; readonly max: number },
  colours: ThemeColours,
  scaled?: ScaledAxis,
): Colouring {
  if (spec.kind !== 'line') return SERIES;
  const lines = thresholdsOf(spec);
  const drawnLines = scaled?.lines ?? lines;
  if (spec.bandPatterns === true) {
    const bands = bandsOf(drawnLines, spec, plot, drawn);
    return bands.length > 0 ? { kind: 'patterns', bands } : SERIES;
  }
  const source = spec.colourBy?.d2 ?? 'series';
  if (source === 'thresholds' && lines.some((l) => Number.isFinite(l.value))) {
    return { kind: 'thresholds', bands: bandsOf(drawnLines, spec, plot, drawn) };
  }
  if (source === 'series') return SERIES;
  const d = spec.colourDomain ?? { lo: auto.min, hi: auto.max };
  const bottom = plot.y + plot.height;
  const span = drawn.max - drawn.min;
  const linear = (v: number): number =>
    span > 0 ? bottom - ((v - drawn.min) / span) * plot.height : bottom - plot.height / 2;
  // A domain end the scale has no value for (log of v <= 0) takes the auto domain's.
  const row = (v: number, fallback: number): number => {
    const y = scaled === undefined ? linear(v) : scaled.row(v);
    return Number.isFinite(y) || scaled === undefined ? y : scaled.row(fallback);
  };
  let lo = row(d.lo, auto.min);
  let hi = row(d.hi, auto.max);
  // A point domain (lo = hi) is the ramp's middle everywhere (T30-002).
  if (!(Math.abs(lo - hi) > 1e-9)) {
    lo += 1e6;
    hi -= 1e6;
  }
  return { kind: 'value', lo, hi, lut: colours.valueRamp };
}

/** The ramp's colour at CSS row `y` of a `value` colouring. */
export function rampAt(c: Extract<Colouring, { kind: 'value' }>, y: number): string {
  return lutColour(c.lut, (c.lo - y) / (c.lo - c.hi));
}

/** The vertical gradient of a `value` colouring's strokes: 64 LUT stops, lo row to hi row. */
export function rampGradient(
  ctx: Ctx2D,
  c: Extract<Colouring, { kind: 'value' }>,
  x: number,
): CanvasGradient {
  const g = ctx.createLinearGradient(x, c.lo, x, c.hi);
  for (let j = 0; j < RAMP_STOPS; j++) {
    const t = j / (RAMP_STOPS - 1);
    g.addColorStop(t, lutColour(c.lut, t));
  }
  return g;
}

/**
 * A fill's paint under a `value` colouring (T30-004): 64 stops over the plot's rows, each the
 * ramp at its row with the fill's alpha profile (`bottom` at the row `floor`, `top` farthest from it).
 */
export function rampFillGradient(
  ctx: Ctx2D,
  c: Extract<Colouring, { kind: 'value' }>,
  plot: PlotRect,
  top: number,
  bottom: number,
  floor: number = plot.y + plot.height,
): CanvasGradient {
  const g = ctx.createLinearGradient(0, plot.y, 0, plot.y + plot.height);
  const reach = fillReach(plot, floor);
  const alphaAt = (f: number): number =>
    floor >= plot.y + plot.height
      ? top + f * (bottom - top)
      : bottom + (Math.abs(plot.y + f * plot.height - floor) / reach) * (top - bottom);
  for (let j = 0; j < RAMP_STOPS; j++) {
    const f = j / (RAMP_STOPS - 1);
    g.addColorStop(f, withAlpha(rampAt(c, plot.y + f * plot.height), alphaAt(f)));
  }
  return g;
}

/** Runs `draw` clipped to the band's strip (the full canvas width either side of the plot). */
export function inBand(ctx: Ctx2D, plot: PlotRect, b: ColourBand, draw: () => void): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x - plot.width, b.y0, 3 * plot.width, b.y1 - b.y0);
  ctx.clip();
  draw();
  ctx.restore();
}

/**
 * Strokes a series under colouring `c`: `stroke` is called with the paint (the series colour, the
 * ramp's gradient or a band's state colour), once per band where the colouring has bands.
 */
export function strokeColoured(
  ctx: Ctx2D,
  c: Colouring,
  plot: PlotRect,
  colour: string,
  state: Readonly<Record<HealthState, string>>,
  stroke: (paint: string | CanvasGradient) => void,
): void {
  switch (c.kind) {
    case 'series':
      stroke(colour);
      return;
    case 'value':
      stroke(rampGradient(ctx, c, plot.x));
      return;
    case 'thresholds':
      for (const b of c.bands) {
        inBand(ctx, plot, b, () => {
          stroke(state[b.state]);
        });
      }
      return;
    case 'patterns':
      for (const b of c.bands) {
        inBand(ctx, plot, b, () => {
          const dash = BAND_DASH[b.state];
          ctx.setLineDash(dash);
          if (b.state === 'failing') ctx.lineCap = 'round';
          stroke(colour);
          ctx.setLineDash([]);
          ctx.lineCap = 'butt';
        });
      }
  }
}

/**
 * The strips a styled mark is drawn in under `c`, each with its flat colour: the bands, or 32
 * strips of the ramp at their middle rows; null for the series (and the patterns: the draw style
 * is its own pattern).
 */
export function colourStrips(
  c: Colouring,
  plot: PlotRect,
  state: Readonly<Record<HealthState, string>>,
): { readonly band: ColourBand; readonly colour: string }[] | null {
  if (c.kind === 'thresholds') return c.bands.map((band) => ({ band, colour: state[band.state] }));
  if (c.kind !== 'value') return null;
  const h = plot.height / VALUE_STRIPS;
  return Array.from({ length: VALUE_STRIPS }, (_, k) => {
    // The first and last strips run past the plot (a mark's round end).
    const y0 = k === 0 ? plot.y - plot.height : plot.y + k * h;
    const y1 = k === VALUE_STRIPS - 1 ? plot.y + 2 * plot.height : plot.y + (k + 1) * h;
    return {
      band: { y0, y1, state: 'ok' as const },
      colour: rampAt(c, plot.y + (k + 0.5) * h),
    };
  });
}

/**
 * The styled fills under a `value` or `thresholds` colouring (T30-004): the fill's alpha profile
 * (`hue` and `scheme` as `none`) in the ramp at each row, or in each band's state colour (the base
 * in `ok`), cut at the threshold rows.
 */
export function drawColouredFills(
  ctx: Ctx2D,
  fill: Exclude<FillStyle, 'auto' | null>,
  fills: readonly SeriesFill[],
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
  c: Extract<Colouring, { kind: 'value' | 'thresholds' }>,
  scheme: {
    readonly lines: readonly ThresholdLine[];
    readonly direction: 'above' | 'below';
    readonly state: Readonly<Record<HealthState, string>>;
  },
): void {
  const flat = { ...fill, gradient: fill.gradient === 'opacity' ? 'opacity' : 'none' } as const;
  for (const f of fills) {
    if (f.polys.length === 0) continue;
    if (c.kind === 'value') {
      const p = fillPaint(flat, f.colour, f.alphaMul);
      tracePolys(ctx, f.polys);
      ctx.fillStyle = rampFillGradient(ctx, c, plot, p.top.alpha, p.bottom.alpha, f.floor);
      ctx.fill();
      continue;
    }
    const byState = new Map<ThresholdState | null, (typeof f.polys)[number][]>();
    for (const p of schemePieces(f.polys, scheme.lines, scheme.direction, plot, domain)) {
      const list = byState.get(p.state);
      if (list === undefined) byState.set(p.state, [p.poly]);
      else list.push(p.poly);
    }
    for (const [state, polys] of byState) {
      const p = fillPaint(flat, scheme.state[state ?? 'ok'], f.alphaMul);
      tracePolys(ctx, polys);
      ctx.fillStyle = fillGradient(
        ctx,
        plot,
        f.floor,
        withAlpha(p.top.colour, p.top.alpha),
        withAlpha(p.bottom.colour, p.bottom.alpha),
      );
      ctx.fill();
    }
  }
}
