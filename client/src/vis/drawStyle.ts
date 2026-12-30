/**
 * Draw styles (T27-001, T27-005, T27-010; #406, T27 I-2): the geometry of a line's width, dash,
 * dot, points and bars draw style, in CSS px of the plot, and the negative-Y transform. The engine's
 * `dash-scene::draw_style` is the same algorithm, operation for operation in f64, on the same
 * fixtures (`engine/fixtures/style-draw.json`): Canvas 2D strokes the runs and fills the discs and
 * rectangles built here, the engine draws the same shapes with its anti-aliased shape pipeline.
 *
 * A series' path (`seriesPath`) is its drawn columns (one per CSS px, ADR-0014 §4) at the column
 * centre: each column's first, min, max and last sample in time order (a decimated column keeps
 * its extremes, so the coverage stays lossless), joined to the next column unless a NaN lies
 * between them, plus the joins to the samples past each plot edge (as the fill's, so a dash runs
 * to the edges while the window glides). Pieces break at a NaN. Dashes are cut along each piece
 * in screen space, the pattern continuous across columns; dots sit every `3 × width + 1` CSS px
 * (a gap of `2 × width + 1` between dots of diameter `width`).
 */
import type { SeriesFrame } from '../data/frames';
import type {
  BarStyle,
  DashStyle,
  DrawStyle,
  LineStyle,
  PlotRect,
  PointsMode,
  TimeWindow,
  ValueRange,
} from '../engine/api';
import { tickY } from '../engine/canvas2d/valueTicks';
import { size } from '../styles/tokens';

export type Pt = readonly [number, number];

/** The default dash, CSS px on and off (T27 §6). */
export const DEFAULT_DASH: readonly [number, number] = [8, 4];
/** The default point diameter, CSS px (T27 §6). */
export const DEFAULT_POINT_SIZE = 5;
/** The default bar: 0.8 of the step, centred on the sample (T27 §6). */
export const DEFAULT_BAR: BarStyle = Object.freeze({ width: 0.8, align: 'centre' });
/** A bars series with one sample takes this share of the window as its step. */
export const LONE_BAR_SHARE = 1 / 20;

/** The stroke a style draws (T27-001). */
export type Stroke =
  | { readonly kind: 'none' }
  | { readonly kind: 'solid'; readonly width: number }
  | { readonly kind: 'dash'; readonly width: number; readonly on: number; readonly off: number }
  | { readonly kind: 'dot'; readonly width: number };

/** The draw members of `style` with their defaults. */
export interface DrawOf {
  readonly draw: DrawStyle;
  readonly width: number;
  readonly dash: DashStyle;
  readonly points: PointsMode;
  readonly pointSize: number;
  readonly negateY: boolean;
  readonly bar: BarStyle;
}

/** `style`'s draw members, each absent one at its seam default (today's picture). */
export function drawOf(style: LineStyle): DrawOf {
  return {
    draw: style.draw ?? 'line',
    width: style.width ?? size['chart-line'],
    dash: style.dash ?? null,
    points: style.points ?? 'never',
    pointSize: style.pointSize ?? DEFAULT_POINT_SIZE,
    negateY: style.negateY ?? false,
    bar: style.bar ?? DEFAULT_BAR,
  };
}

/** The stroke of a style: none for bars, points or width 0. */
export function strokeOf(style: LineStyle): Stroke {
  const d = drawOf(style);
  if (d.draw !== 'line' || !(d.width > 0)) return { kind: 'none' };
  if (d.dash === null) return { kind: 'solid', width: d.width };
  if (d.dash === 'dot') return { kind: 'dot', width: d.width };
  return { kind: 'dash', width: d.width, on: d.dash[0], off: d.dash[1] };
}

/**
 * How far the style's shapes stand out from a value's row, whole CSS px: a dash's or a step's half
 * width, a dot, a lone sample's disc or a point. 0 for bars, which end at the plot.
 */
export function marksReach(style: LineStyle): number {
  const s = strokeOf(style);
  const d = drawOf(style);
  const points = d.draw === 'points' || (d.draw === 'line' && d.points !== 'never');
  return Math.ceil(Math.max(s.kind === 'none' ? 0 : s.width, points ? d.pointSize / 2 : 0));
}

/**
 * Whether the style replaces the line's own stroke (the plain decimated line) with the shapes
 * built here: a dash, dots, bars, points only, no stroke at all, or a solid stroke along joins
 * that are not straight (a step or smooth interpolation, T27-002, #407).
 */
export function replacesStroke(style: LineStyle): boolean {
  const k = strokeOf(style).kind;
  return k !== 'solid' || (style.interpolation ?? 'linear') !== 'linear';
}

/** The path of one series: pieces (broken at NaN), the in-window vertices and their extent. */
export interface SeriesPath {
  /** Polylines, CSS px; a piece of one vertex is a lone sample. */
  readonly pieces: readonly (readonly Pt[])[];
  /** The vertices of the samples inside the window (the points of `always`). */
  readonly points: readonly Pt[];
  /** Finite samples inside the window. */
  readonly count: number;
  /** CSS px from the first to the last of them (unsnapped). */
  readonly spanPx: number;
}

/** The plot's whole CSS px columns. */
function columnCount(plot: PlotRect): number {
  return Math.max(0, Math.floor(plot.width));
}

/** The column of `t` over `n` columns, clamped (canvas2d `columnOf`). */
function columnOf(t: number, w: TimeWindow, n: number): number {
  const x = Math.floor(((t - w.fromMs) / (w.toMs - w.fromMs)) * n);
  return Math.min(n - 1, Math.max(0, x));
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

/** The row of `v` on `domain` (`tickY`, as every line mark). */
function rowOf(v: number, d: ValueRange, plot: PlotRect): number {
  return tickY(v, d.min, d.max, plot.y, plot.height);
}

/** A sample of a column: its index and value. */
interface Sample {
  readonly k: number;
  readonly v: number;
}

/** One column's first, min, max and last sample. */
interface Agg {
  readonly x: number;
  readonly first: Sample;
  min: Sample;
  max: Sample;
  last: Sample;
}

/**
 * The path of one series (CSS px): see the module comment. `ts` sorted; `vs` the drawn values
 * (negated or stacked tops).
 */
export function seriesPath(
  ts: Float64Array,
  vs: Float64Array,
  w: TimeWindow,
  plot: PlotRect,
  domain: ValueRange,
): SeriesPath {
  const n = columnCount(plot);
  const len = Math.min(ts.length, vs.length);
  const empty: SeriesPath = { pieces: [], points: [], count: 0, spanPx: 0 };
  if (n === 0 || !(w.toMs > w.fromMs) || len === 0) return empty;
  const span = w.toMs - w.fromMs;
  const linX = (t: number): number => plot.x + ((t - w.fromMs) / span) * plot.width;
  const y = (v: number): number => rowOf(v, domain, plot);
  const fin = (k: number): boolean => Number.isFinite(vs[k] ?? NaN);
  const a = firstAt(ts.subarray(0, len), w.fromMs, false);
  const b = firstAt(ts.subarray(0, len), w.toMs, true);
  const leftEdge = a >= 1 && a < len && fin(a - 1) && fin(a);
  const rightEdge = b >= 1 && b < len && fin(b - 1) && fin(b);
  const pieces: Pt[][] = [];
  const points: Pt[] = [];
  let cur: Pt[] | null = null;
  let agg: Agg | null = null;
  let count = 0;
  let firstT = NaN;
  let lastT = NaN;
  const push = (p: Pt): void => {
    if (cur === null) {
      cur = [p];
      pieces.push(cur);
    } else cur.push(p);
  };
  const flush = (): void => {
    if (agg === null) return;
    const g = agg;
    agg = null;
    // In time order (first ≤ the extremes ≤ last), each sample once.
    const [e0, e1] = g.min.k <= g.max.k ? [g.min, g.max] : [g.max, g.min];
    const cx = plot.x + g.x + 0.5;
    let prev = -1;
    for (const s of [g.first, e0, e1, g.last]) {
      if (s.k === prev) continue;
      prev = s.k;
      const p: Pt = [cx, y(s.v)];
      push(p);
      points.push(p);
    }
  };
  const from = leftEdge ? a - 1 : a;
  const to = rightEdge ? b : b - 1;
  for (let k = from; k <= to; k++) {
    const t = ts[k] ?? NaN;
    const v = vs[k] ?? NaN;
    if (!Number.isFinite(v)) {
      flush();
      cur = null;
      continue;
    }
    if (!(t >= w.fromMs && t <= w.toMs)) {
      flush();
      push([linX(t), y(v)]);
      continue;
    }
    count += 1;
    if (Number.isNaN(firstT)) firstT = t;
    lastT = t;
    const x = columnOf(t, w, n);
    const s: Sample = { k, v };
    if (agg !== null && agg.x === x) {
      if (v < agg.min.v) agg.min = s;
      if (v > agg.max.v) agg.max = s;
      agg.last = s;
    } else {
      flush();
      agg = { x, first: s, min: s, max: s, last: s };
    }
  }
  flush();
  const spanPx = count > 1 ? linX(lastT) - linX(firstT) : 0;
  return { pieces, points, count, spanPx };
}

/** The point `f` of the way from `a` to `b`. */
function lerp(a: Pt, b: Pt, f: number): Pt {
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/** The length of a segment. */
function segLen(a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * The dashes of `pieces` (T27-001): `on` CSS px drawn, `off` skipped, starting drawn at each
 * piece's first vertex and continuous over its vertices (so across columns); a dash that ends on a
 * vertex ends there. Each dash is a polyline of ≥ 2 vertices, stroked with butt ends and round
 * joins.
 */
export function dashRuns(pieces: readonly (readonly Pt[])[], on: number, off: number): Pt[][] {
  const runs: Pt[][] = [];
  if (!(on > 0)) return runs;
  // No gap: the pieces themselves.
  if (!(off > 0)) return pieces.filter((p) => p.length >= 2).map((p) => [...p]);
  for (const piece of pieces) {
    const p0 = piece[0];
    if (p0 === undefined || piece.length < 2) continue;
    let drawn = true;
    let left = on;
    let run: Pt[] | null = [p0];
    for (let i = 1; i < piece.length; i++) {
      const a = piece[i - 1] as Pt;
      const b = piece[i] as Pt;
      const len = segLen(a, b);
      let pos = 0;
      while (len - pos >= left) {
        pos += left;
        const pt = lerp(a, b, pos / len);
        if (drawn) {
          if (run !== null) {
            run.push(pt);
            runs.push(run);
          }
          run = null;
        } else {
          run = [pt];
        }
        drawn = !drawn;
        left = drawn ? on : off;
      }
      left -= len - pos;
      if (drawn && run !== null) run.push(b);
    }
    if (run !== null && run.length >= 2) runs.push(run);
  }
  return runs;
}

/** The distance between dot centres of a `width` dotted line, CSS px (T27-001). */
export function dotPeriod(width: number): number {
  return 3 * width + 1;
}

/** The centres of the dots of `pieces` (T27-001): every `dotPeriod(width)` along each piece. */
export function dotCentres(pieces: readonly (readonly Pt[])[], width: number): Pt[] {
  const out: Pt[] = [];
  const p = dotPeriod(width);
  for (const piece of pieces) {
    if (piece.length < 2) continue;
    let acc = 0;
    let next = 0;
    for (let i = 1; i < piece.length; i++) {
      const a = piece[i - 1] as Pt;
      const b = piece[i] as Pt;
      const len = segLen(a, b);
      while (next <= acc + len) {
        out.push(len > 0 ? lerp(a, b, (next - acc) / len) : a);
        next += p;
      }
      acc += len;
    }
  }
  return out;
}

/** The lone samples of `pieces` (one vertex each): drawn as a disc of radius `width`. */
export function loneCentres(pieces: readonly (readonly Pt[])[]): Pt[] {
  const out: Pt[] = [];
  for (const piece of pieces) {
    const p = piece[0];
    if (piece.length === 1 && p !== undefined) out.push(p);
  }
  return out;
}

/**
 * Whether a series draws its points (T27-001): `always` at every drawn sample; `auto` when the
 * drawn mean sample spacing is at least `3 × size + 4` CSS px (a lone sample always); `never` not.
 */
export function showsPoints(mode: PointsMode, path: SeriesPath, pointSize: number): boolean {
  if (mode === 'never' || path.count === 0) return false;
  if (mode === 'always' || path.count === 1) return true;
  return path.spanPx / (path.count - 1) >= 3 * pointSize + 4;
}

/**
 * `showsPoints('auto', seriesPath(…), pointSize)` without building the path: the same count and
 * span from one scan of the window's samples, so a dense series costs no allocation per frame.
 */
export function autoPointsShown(
  ts: Float64Array,
  vs: Float64Array,
  w: TimeWindow,
  plot: PlotRect,
  pointSize: number,
): boolean {
  const len = Math.min(ts.length, vs.length);
  if (columnCount(plot) === 0 || !(w.toMs > w.fromMs) || len === 0) return false;
  const span = w.toMs - w.fromMs;
  const linX = (t: number): number => plot.x + ((t - w.fromMs) / span) * plot.width;
  const a = firstAt(ts.subarray(0, len), w.fromMs, false);
  const b = firstAt(ts.subarray(0, len), w.toMs, true);
  let count = 0;
  let firstT = NaN;
  let lastT = NaN;
  for (let k = a; k < b; k++) {
    if (!Number.isFinite(vs[k] ?? NaN)) continue;
    const t = ts[k] ?? NaN;
    count += 1;
    if (Number.isNaN(firstT)) firstT = t;
    lastT = t;
  }
  const spanPx = count > 1 ? linX(lastT) - linX(firstT) : 0;
  return showsPoints('auto', { pieces: [], points: [], count, spanPx }, pointSize);
}

/** A bar, CSS px, clipped to the plot. */
export interface BarRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** The bars' floor (T27-001): 0, or the axis minimum when 0 is outside the axis. */
export function barFloor(domain: ValueRange): number {
  return domain.min <= 0 && 0 <= domain.max ? 0 : domain.min;
}

/** The step of a bars series: its smallest positive sample spacing, ms; NaN with none. */
function barStep(ts: Float64Array, len: number): number {
  let step = Infinity;
  for (let k = 1; k < len; k++) {
    const d = (ts[k] ?? NaN) - (ts[k - 1] ?? NaN);
    if (d > 0 && d < step) step = d;
  }
  return step === Infinity ? NaN : step;
}

/** `[x0, y0, x1, y1]` clipped to the plot as a rect; null when nothing is left. */
function clipBar(x0: number, y0: number, x1: number, y1: number, plot: PlotRect): BarRect | null {
  const cx0 = Math.max(x0, plot.x);
  const cx1 = Math.min(x1, plot.x + plot.width);
  const cy0 = Math.max(y0, plot.y);
  const cy1 = Math.min(y1, plot.y + plot.height);
  return cx1 > cx0 && cy1 > cy0 ? { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 } : null;
}

/**
 * The bars of one series (T27-001): one per finite sample, `bar.width` of the series' step (its
 * smallest sample spacing; `LONE_BAR_SHARE` of the window for one sample), before, centred on or
 * after the sample time, from its stacked `base` (T27-004) or the axis floor to the value. With
 * more samples in the window than CSS px columns, one bar per column spans the extremes of the
 * column's bars instead (lossless coverage, a bounded count). `floor`: the axis floor in `domain`'s
 * units, for values projected on to it from another axis (#565).
 */
export function barRects(
  ts: Float64Array,
  vs: Float64Array,
  base: Float64Array | null,
  w: TimeWindow,
  plot: PlotRect,
  domain: ValueRange,
  bar: BarStyle,
  floor = barFloor(domain),
): BarRect[] {
  const out: BarRect[] = [];
  const n = columnCount(plot);
  const len = Math.min(ts.length, vs.length);
  if (n === 0 || !(w.toMs > w.fromMs) || len === 0) return out;
  const span = w.toMs - w.fromMs;
  const linX = (t: number): number => plot.x + ((t - w.fromMs) / span) * plot.width;
  const y = (v: number): number => rowOf(v, domain, plot);
  const bottomOf = (k: number): number => (base === null ? floor : (base[k] ?? NaN));
  const a = firstAt(ts.subarray(0, len), w.fromMs, false);
  const b = firstAt(ts.subarray(0, len), w.toMs, true);
  if (b - a > n) {
    // Dense: one bar per column over the extremes of its bars.
    const lo = new Float64Array(n).fill(Infinity);
    const hi = new Float64Array(n).fill(-Infinity);
    for (let k = a; k < b; k++) {
      const v = vs[k] ?? NaN;
      const f = bottomOf(k);
      if (!Number.isFinite(v) || !Number.isFinite(f)) continue;
      const x = columnOf(ts[k] ?? NaN, w, n);
      lo[x] = Math.min(lo[x] ?? Infinity, Math.min(v, f));
      hi[x] = Math.max(hi[x] ?? -Infinity, Math.max(v, f));
    }
    for (let x = 0; x < n; x++) {
      const l = lo[x] ?? Infinity;
      const h = hi[x] ?? -Infinity;
      // A column without a bar keeps ±∞ (never NaN: only finite values reach it).
      if (h < l) continue;
      const r = clipBar(plot.x + x, y(h), plot.x + x + 1, y(l), plot);
      if (r !== null) out.push(r);
    }
    return out;
  }
  const step = barStep(ts, len);
  const width = bar.width * (Number.isNaN(step) ? span * LONE_BAR_SHARE : step);
  for (let k = 0; k < len; k++) {
    const t = ts[k] ?? NaN;
    const v = vs[k] ?? NaN;
    const f = bottomOf(k);
    if (!Number.isFinite(v) || !Number.isFinite(f)) continue;
    const t0 = bar.align === 'before' ? t - width : bar.align === 'after' ? t : t - width / 2;
    const t1 = t0 + width;
    if (t1 < w.fromMs || t0 > w.toMs) continue;
    const yv = y(v);
    const yf = y(f);
    const r = clipBar(linX(t0), Math.min(yv, yf), linX(t1), Math.max(yv, yf), plot);
    if (r !== null) out.push(r);
  }
  return out;
}

/**
 * An auto value domain's data extent (T27-005; `negates`: a series on it is): a negated line keeps 0 on its axis
 * (the top), as an unnegated one keeps it at the bottom, so the picture hangs from 0.
 */
export function negatedExtent(
  w: { readonly min: number; readonly max: number },
  negates: boolean,
): { min: number; max: number } {
  return negates && w.max < 0 ? { min: w.min, max: 0 } : { ...w };
}

const negatedCache = new WeakMap<readonly SeriesFrame[], readonly SeriesFrame[]>();

/** The series with every value negated (T27-005), cached per list. */
export function negatedSeries(series: readonly SeriesFrame[]): readonly SeriesFrame[] {
  let out = negatedCache.get(series);
  if (out === undefined) {
    out = series.map((s) => ({ ...s, values: s.values.map((v) => -v) }));
    negatedCache.set(series, out);
  }
  return out;
}
