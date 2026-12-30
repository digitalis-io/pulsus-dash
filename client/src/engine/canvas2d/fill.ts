/**
 * The styled fill (T27-003, T27-004; #405): a band per shown series from its base (a stacked
 * series' bottom, else `fillFloor`: zero, or the plot's edge nearest to it) to its line, drawn before any stroke. The engine's
 * `dash-scene::style` builds the same polygons and paints (`engine/fixtures/style-bands.json`,
 * T27-010) and draws them as triangles.
 *
 * The band follows the line's joins (ADR-0036 decision 3): one join per pair of consecutive drawn
 * columns, from the last sample of the one to the first of the next, broken where a NaN precedes a
 * column's first sample; with the line's joins across the plot's edges (`edgeJoins`), so it runs to
 * the edges while the window glides. Each join is a trapezoid with vertical sides, split where its
 * top crosses its base (a series changing sign between piles), and clipped to the plot rectangle
 * (ADR-0036 decision 4: above the plot the band fills from the top row, below it not at all). With
 * `scheme`, each piece is cut at the threshold rows and painted in its step's state colour. Under a
 * step or smooth interpolation (T27-002, #407) the joins bend as the line's do
 * (`vis/interpolation.ts` `interpolateJoins`) before they are cut into polygons.
 */
import type {
  FillStyle,
  Interpolation,
  PlotRect,
  ThresholdLine,
  ThresholdState,
  TimeWindow,
  ValueRange,
} from '../api';
import { interpolateJoins, type BandJoin } from '../../vis/interpolation';
import { columnCount, columnOf } from './columns';
import type { Ctx2D } from './ctx';
import { withAlpha } from './palette';
import { tickY } from './valueTicks';

export type Pt = readonly [number, number];
export type Poly = readonly Pt[];

type Axis = 0 | 1;

/** Sutherland–Hodgman against one line: keeps the side where `p[axis]` ≥ c (`keepAbove`) or ≤ c. */
function clipPlane(poly: Poly, axis: Axis, c: number, keepAbove: boolean): Pt[] {
  const out: Pt[] = [];
  const inside = (p: Pt): boolean => (keepAbove ? p[axis] >= c : p[axis] <= c);
  const cross = (a: Pt, b: Pt): Pt => {
    const t = (c - a[axis]) / (b[axis] - a[axis]);
    const other = (p: Pt): number => (axis === 0 ? p[1] : p[0]);
    const o = other(a) + t * (other(b) - other(a));
    return axis === 0 ? [c, o] : [o, c];
  };
  for (let k = 0; k < poly.length; k++) {
    const a = poly[k];
    const b = poly[(k + 1) % poly.length];
    if (a === undefined || b === undefined) continue;
    const ia = inside(a);
    const ib = inside(b);
    if (ia) out.push(a);
    if (ia !== ib) out.push(cross(a, b));
  }
  return out;
}

/** Twice the polygon's area, unsigned (the shoelace sum). */
function area2(p: Poly): number {
  let a = 0;
  for (let k = 0; k < p.length; k++) {
    const u = p[k];
    const v = p[(k + 1) % p.length];
    if (u === undefined || v === undefined) continue;
    a += u[0] * v[1] - v[0] * u[1];
  }
  return Math.abs(a);
}

/** The smallest twice-area kept, CSS px²: a clipped sliver along an edge draws nothing. */
const MIN_AREA2 = 1e-9;

/** `poly` clipped to the rectangle; empty when no area is left. */
export function clipRect(poly: Poly, r: PlotRect): Pt[] {
  let p: Pt[] = [...poly];
  p = clipPlane(p, 0, r.x, true);
  p = clipPlane(p, 0, r.x + r.width, false);
  p = clipPlane(p, 1, r.y, true);
  p = clipPlane(p, 1, r.y + r.height, false);
  return p.length >= 3 && area2(p) > MIN_AREA2 ? p : [];
}

/** The join's polygons before clipping: one trapezoid, or two triangles where top crosses base. */
function joinPolys(j: BandJoin): Poly[] {
  const d0 = j.b0 - j.t0;
  const d1 = j.b1 - j.t1;
  if (d0 === 0 && d1 === 0) return [];
  if ((d0 > 0 && d1 < 0) || (d0 < 0 && d1 > 0)) {
    const s = d0 / (d0 - d1);
    const xm = j.x0 + s * (j.x1 - j.x0);
    const ym = j.t0 + s * (j.t1 - j.t0);
    return [
      [
        [j.x0, j.t0],
        [xm, ym],
        [j.x0, j.b0],
      ],
      [
        [xm, ym],
        [j.x1, j.t1],
        [j.x1, j.b1],
      ],
    ];
  }
  return [
    [
      [j.x0, j.t0],
      [j.x1, j.t1],
      [j.x1, j.b1],
      [j.x0, j.b0],
    ],
  ];
}

interface BandColumn {
  readonly x: number;
  readonly first: number;
  last: number;
  readonly gapLead: boolean;
}

/**
 * The value that the fill of an unstacked series ends at, in the axis's scale units (T27-003, #888): 0 where
 * a linear axis has it, else the end of the axis nearest to 0. Any other scale: the axis's low end.
 */
export function fillEnd(domain: ValueRange, linear: boolean): number {
  if (!linear || domain.min >= 0) return domain.min;
  return Math.min(0, domain.max);
}

/** The row of the value `end` (`fillEnd`): the plot's floor for the axis's low end, exactly. */
export function fillFloor(end: number, plot: PlotRect, domain: ValueRange): number {
  return end === domain.min
    ? plot.y + plot.height
    : tickY(end, domain.min, domain.max, plot.y, plot.height);
}

/**
 * The band polygons of one series (CSS px, clipped to the plot): `top` its drawn values, `base`
 * its band's bottom per sample (null: the row `floor`), on the axis [min, max], its joins under
 * `mode` (T27-002). A sample whose top or base is not finite is a gap.
 */
export function bandPolygons(
  ts: Float64Array,
  top: Float64Array,
  base: Float64Array | null,
  w: TimeWindow,
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
  mode: Interpolation = 'linear',
  floor: number = plot.y + plot.height,
): Pt[][] {
  const n = columnCount(plot);
  if (n === 0 || !(w.toMs > w.fromMs)) return [];
  const y = (v: number): number => tickY(v, domain.min, domain.max, plot.y, plot.height);
  const finite = (i: number): boolean =>
    Number.isFinite(top[i] ?? NaN) && (base === null || Number.isFinite(base[i] ?? NaN));
  const yt = (i: number): number => y(top[i] ?? NaN);
  const yb = (i: number): number => (base === null ? floor : y(base[i] ?? NaN));
  const cols: BandColumn[] = [];
  let gap = false;
  let cur: BandColumn | null = null;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i] ?? NaN;
    if (!(t >= w.fromMs && t <= w.toMs)) continue;
    if (!finite(i)) {
      gap = true;
      continue;
    }
    const x = columnOf(t, w, n);
    if (cur === null || cur.x !== x) {
      cur = { x, first: i, last: i, gapLead: gap };
      cols.push(cur);
    } else cur.last = i;
    gap = false;
  }
  const joins: BandJoin[] = [];
  const join = (x0: number, i: number, x1: number, j: number): void => {
    joins.push({ x0, x1, t0: yt(i), t1: yt(j), b0: yb(i), b1: yb(j) });
  };
  // The joins across the plot's edges, as the line draws them (`edgeSegments.ts` `edgeJoins`): from
  // the last sample at or before each edge to the next, the end in view at its column's centre.
  const span = w.toMs - w.fromMs;
  const xOf = (t: number): number =>
    t >= w.fromMs && t <= w.toMs
      ? plot.x + columnOf(t, w, n) + 0.5
      : plot.x + ((t - w.fromMs) / span) * plot.width;
  const edge = (a: number): void => {
    if (a < 0 || a + 1 >= ts.length || !finite(a) || !finite(a + 1)) return;
    const ta = ts[a] ?? NaN;
    const tb = ts[a + 1] ?? NaN;
    if (!(tb > ta)) return;
    join(xOf(ta), a, xOf(tb), a + 1);
  };
  const left = ts.length < 2 ? -1 : firstAt(ts, w.fromMs, false) - 1;
  const right = ts.length < 2 ? -1 : firstAt(ts, w.toMs, true) - 1;
  edge(left);
  for (let k = 1; k < cols.length; k++) {
    const p = cols[k - 1];
    const c = cols[k];
    if (p === undefined || c === undefined || c.gapLead) continue;
    join(plot.x + p.x + 0.5, p.last, plot.x + c.x + 0.5, c.first);
  }
  if (right !== left) edge(right);
  const out: Pt[][] = [];
  for (const j of interpolateJoins(joins, mode)) {
    if (![j.t0, j.t1, j.b0, j.b1].every(Number.isFinite) || !(j.x1 > j.x0)) continue;
    for (const p of joinPolys(j)) {
      const c = clipRect(p, plot);
      if (c.length > 0) out.push(c);
    }
  }
  return out;
}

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

/** sRGB channel (0–1) to linear light and back. */
const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** `#rrggbb` with its OKLCH hue turned by `deg` (T27-003 `hue`), clipped to sRGB, upper case. */
export function hueShift(hex: string, deg: number): string {
  const ch = (k: number): number => toLinear(parseInt(hex.slice(1 + 2 * k, 3 + 2 * k), 16) / 255);
  const [r, g, b] = [ch(0), ch(1), ch(2)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const c = Math.hypot(A, B);
  const h = Math.atan2(B, A) + (deg * Math.PI) / 180;
  const a2 = c * Math.cos(h);
  const b2 = c * Math.sin(h);
  const l2 = (L + 0.3963377774 * a2 + 0.2158037573 * b2) ** 3;
  const m2 = (L - 0.1055613458 * a2 - 0.0638541728 * b2) ** 3;
  const s2 = (L - 0.0894841775 * a2 - 1.291485548 * b2) ** 3;
  const out = [
    4.0767416621 * l2 - 3.3077115913 * m2 + 0.2309699292 * s2,
    -1.2684380046 * l2 + 2.6097574011 * m2 - 0.3413193965 * s2,
    -0.0041960863 * l2 - 0.7034186147 * m2 + 1.707614701 * s2,
  ];
  const hx = (v: number): string =>
    Math.round(toSrgb(Math.min(1, Math.max(0, v))) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${out.map(hx).join('')}`.toUpperCase();
}

/** The hue turn of the `hue` gradient, each way from the series hue (T27-003). */
export const HUE_TURN = 12;

/** A vertical paint: `top` at the plot's edge farthest from the fill's floor, `bottom` at the floor. */
export interface FillPaint {
  readonly top: { readonly colour: string; readonly alpha: number };
  readonly bottom: { readonly colour: string; readonly alpha: number };
}

/**
 * The paint of a `none`, `opacity` or `hue` fill of `colour` at `alphaMul` × opacity (T27-003);
 * `scheme` paints per threshold step (`schemePieces`) and is flat here.
 */
export function fillPaint(
  fill: Exclude<FillStyle, 'auto' | null>,
  colour: string,
  alphaMul: number,
): FillPaint {
  const a = (fill.opacity / 100) * alphaMul;
  if (fill.gradient === 'opacity')
    return { top: { colour, alpha: a }, bottom: { colour, alpha: 0 } };
  if (fill.gradient === 'hue') {
    return {
      top: { colour: hueShift(colour, HUE_TURN), alpha: a },
      bottom: { colour: hueShift(colour, -HUE_TURN), alpha: a },
    };
  }
  return { top: { colour, alpha: a }, bottom: { colour, alpha: a } };
}

/** How far a row can lie from the fill's floor inside the plot, CSS px: where the paint is `top`. */
export const fillReach = (plot: PlotRect, floor: number): number =>
  Math.max(floor - plot.y, plot.y + plot.height - floor);

/**
 * The gradient of a fill that ends at the row `floor` (T27-003): `bottom` there and `top` at `fillReach`, the
 * same above and below it, so a mirrored series has the mirror image of the paint.
 */
export function fillGradient(
  ctx: Ctx2D,
  plot: PlotRect,
  floor: number,
  top: string,
  bottom: string,
): CanvasGradient {
  const low = plot.y + plot.height;
  if (floor >= low) {
    const g = ctx.createLinearGradient(0, plot.y, 0, low);
    g.addColorStop(0, top);
    g.addColorStop(1, bottom);
    return g;
  }
  const d = fillReach(plot, floor);
  const g = ctx.createLinearGradient(0, floor - d, 0, floor + d);
  g.addColorStop(0, top);
  g.addColorStop(0.5, bottom);
  g.addColorStop(1, top);
  return g;
}

const SEVERITY: Readonly<Record<ThresholdState, number>> = { watch: 1, degraded: 2, failing: 3 };

/** The most severe step `v` crosses (above: v ≥ value; below: v ≤ value); null for none. */
export function stepState(
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
  v: number,
): ThresholdState | null {
  let best: ThresholdState | null = null;
  for (const l of lines) {
    if (!Number.isFinite(l.value)) continue;
    const hit = direction === 'above' ? v >= l.value : v <= l.value;
    if (hit && (best === null || SEVERITY[l.state] > SEVERITY[best])) best = l.state;
  }
  return best;
}

/** A `scheme` band: the plot rows [y0, y1] (CSS px, top to bottom) and its step's state. */
export interface SchemeBand {
  readonly y0: number;
  readonly y1: number;
  /** Null: no step crossed, the series colour. */
  readonly state: ThresholdState | null;
}

/**
 * The `scheme` bands of the plot (T27-003): cut at the rows of the finite thresholds inside the
 * plot, top to bottom, each tagged with the state of the step its middle row lies in. The fill's
 * pieces and the line's strokes share them, so both change colour at the same row.
 */
export function schemeBands(
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
): SchemeBand[] {
  const bottom = plot.y + plot.height;
  const rows = lines
    .map((l) => l.value)
    .filter(Number.isFinite)
    .map((v) => tickY(v, domain.min, domain.max, plot.y, plot.height))
    .filter((r) => r > plot.y && r < bottom);
  const cuts = [plot.y, ...[...new Set(rows)].sort((a, b) => a - b), bottom];
  const valueAt = (yr: number): number =>
    domain.min + ((bottom - yr) / plot.height) * (domain.max - domain.min);
  const out: SchemeBand[] = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const y0 = cuts[k] ?? plot.y;
    const y1 = cuts[k + 1] ?? bottom;
    out.push({ y0, y1, state: stepState(lines, direction, valueAt((y0 + y1) / 2)) });
  }
  return out;
}

/**
 * The `scheme` pieces of `polys` (T27-003): each cut at the rows of the finite thresholds inside
 * the plot (`schemeBands`), top to bottom, and tagged with its band's state (null: no step
 * crossed, the series colour).
 */
export function schemePieces(
  polys: readonly Poly[],
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
): { readonly poly: Pt[]; readonly state: ThresholdState | null }[] {
  const out: { poly: Pt[]; state: ThresholdState | null }[] = [];
  for (const b of schemeBands(lines, direction, plot, domain)) {
    for (const p of polys) {
      let c: Pt[] = clipPlane(p, 1, b.y0, true);
      c = clipPlane(c, 1, b.y1, false);
      if (c.length >= 3 && area2(c) > MIN_AREA2) out.push({ poly: c, state: b.state });
    }
  }
  return out;
}

/**
 * The clip of what is stroked in band `b`: its rows, either side of the plot. The first and the last band
 * run past the plot, so that a line at the edge of its axis keeps its whole width (#883).
 */
export function bandRect(
  ctx: Ctx2D,
  plot: PlotRect,
  b: { readonly y0: number; readonly y1: number },
): void {
  const bottom = plot.y + plot.height;
  const y0 = b.y0 <= plot.y ? Math.min(b.y0, plot.y - plot.height) : b.y0;
  const y1 = b.y1 >= bottom ? Math.max(b.y1, bottom + plot.height) : b.y1;
  ctx.rect(plot.x - plot.width, y0, 3 * plot.width, y1 - y0);
}

/**
 * Strokes a series once per `scheme` band (T27-003), clipped to the band's rows and in its state
 * colour (the series colour where no step is crossed), so a breach changes colour exactly at its
 * threshold row. Without bands, one stroke in the series colour.
 */
export function strokeBanded(
  ctx: Ctx2D,
  bands: readonly SchemeBand[] | null,
  plot: PlotRect,
  colour: string,
  state: Readonly<Record<ThresholdState, string>>,
  stroke: (colour: string) => void,
): void {
  if (bands === null || bands.length < 2) {
    stroke(colour);
    return;
  }
  for (const b of bands) {
    ctx.save();
    ctx.beginPath();
    bandRect(ctx, plot, b);
    ctx.clip();
    stroke(b.state === null ? colour : state[b.state]);
    ctx.restore();
  }
}

/** One series' styled fill for `drawFills`: its polygons and how to paint them. */
export interface SeriesFill {
  readonly polys: readonly Poly[];
  readonly colour: string;
  /** The selection's dimming of an unmatched series (ADR-0025), else 1. */
  readonly alphaMul: number;
  /** The row that its paint fades towards: the fill's floor, or the plot's for a stacked series. */
  readonly floor: number;
}

/** Traces `polys` as one closed path. */
export function tracePolys(ctx: Ctx2D, polys: readonly Poly[]): void {
  ctx.beginPath();
  for (const poly of polys) {
    poly.forEach(([x, yv], k) => {
      if (k === 0) ctx.moveTo(x, yv);
      else ctx.lineTo(x, yv);
    });
    ctx.closePath();
  }
}

/**
 * Fills each series' polygons (one path per series and paint, so neighbouring joins never blend
 * twice); `scheme` paints each threshold step's piece in its state colour.
 */
export function drawFills(
  ctx: Ctx2D,
  fill: Exclude<FillStyle, 'auto' | null>,
  fills: readonly SeriesFill[],
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
  scheme: {
    readonly lines: readonly ThresholdLine[];
    readonly direction: 'above' | 'below';
    readonly state: Readonly<Record<ThresholdState, string>>;
  },
): void {
  for (const f of fills) {
    if (f.polys.length === 0) continue;
    if (fill.gradient === 'scheme') {
      const a = (fill.opacity / 100) * f.alphaMul;
      const byState = new Map<ThresholdState | null, Poly[]>();
      for (const p of schemePieces(f.polys, scheme.lines, scheme.direction, plot, domain)) {
        const list = byState.get(p.state);
        if (list === undefined) byState.set(p.state, [p.poly]);
        else list.push(p.poly);
      }
      for (const [state, polys] of byState) {
        tracePolys(ctx, polys);
        ctx.fillStyle = withAlpha(state === null ? f.colour : scheme.state[state], a);
        ctx.fill();
      }
      continue;
    }
    const paint = fillPaint(fill, f.colour, f.alphaMul);
    tracePolys(ctx, f.polys);
    ctx.fillStyle = fillGradient(
      ctx,
      plot,
      f.floor,
      withAlpha(paint.top.colour, paint.top.alpha),
      withAlpha(paint.bottom.colour, paint.bottom.alpha),
    );
    ctx.fill();
  }
}
