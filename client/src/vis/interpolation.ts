/**
 * Interpolation and missing data (T27-002, T27-010; #407, T27 I-3): how a line joins its drawn
 * columns, and what it draws at a missing value. The engine's `dash-scene::interpolation` is the
 * same algorithm, operation for operation in f64, on the same fixtures
 * (`engine/fixtures/style-interp.json`).
 *
 * Missing data is a data-space transform of the series as drawn (`missingData`), so every renderer,
 * the fill, the stack and the 3D forms read the same samples: `zero` draws a NaN as 0 before the
 * values are negated and stacked (its raw value stays NaN, the tooltip reads "no value"); then, on
 * the drawn series, `connect` drops a NaN run whose bracketing finite samples are less than
 * `belowMs` apart (null: any run), and `gapAboveMs` inserts a NaN half way between two finite
 * samples further apart than it (its break is always a gap).
 *
 * Interpolation is a screen-space transform of the joins between drawn columns
 * (`interpolatePieces` on a line's path, `interpolateJoins` on a fill's band joins): a decimated
 * column keeps its min/max capsule (T02-015), so the coverage is still lossless. `stepAfter` holds
 * each value to the next column, `stepBefore` holds the next value from the previous column, and
 * `smooth` is the monotone cubic of Fritsch and Carlson over the chain of joins (a join of less than
 * `SMOOTH_MIN_PX` stays straight; a longer one is cut into ≤ `SMOOTH_MAX_STEPS` steps of about
 * `SMOOTH_STEP_PX`). A vertex shared by two joins takes one tangent: the mean of the two secants,
 * 0 where they differ in sign (a local extreme, so the curve never overshoots it), then each join's
 * pair scaled into the circle of radius 3; a chain's end takes its join's secant.
 */
import type { Interpolation, LineStyle, NullsStyle } from '../engine/api';

export type Pt = readonly [number, number];

/** A join shorter than this, CSS px, stays straight under `smooth` (the curve is within 0.5 px). */
export const SMOOTH_MIN_PX = 4;
/** The length of a smooth join's steps, CSS px. */
export const SMOOTH_STEP_PX = 2;
/** At most this many steps per smooth join. */
export const SMOOTH_MAX_STEPS = 64;

const GAP: NullsStyle = Object.freeze({ mode: 'gap' });

/** `style`'s interpolation; absent = `linear`. */
export function interpolationOf(style: LineStyle): Interpolation {
  return style.interpolation ?? 'linear';
}

/** `style`'s missing-value handling; absent = `gap`. */
export function nullsOf(style: LineStyle): NullsStyle {
  return style.nulls ?? GAP;
}

/** `style`'s break-above, ms; null = never. */
export function gapAboveOf(style: LineStyle): number | null {
  const g = style.gapAboveMs;
  return g === undefined || g === null || !(g > 0) ? null : g;
}

/** Whether `style` changes the drawn samples for missing data (zero, connect or break-above). */
export function transformsMissing(style: LineStyle): boolean {
  return nullsOf(style).mode !== 'gap' || gapAboveOf(style) !== null;
}

/** The cache key of `style`'s missing-data transform. */
export function missingKey(style: LineStyle): string {
  const n = nullsOf(style);
  const below = n.mode === 'connect' ? String(n.belowMs) : '';
  return `${n.mode}\u0000${below}\u0000${String(gapAboveOf(style))}`;
}

/** `vs` with every value that is not finite drawn as 0 (`nulls` `zero`, T27-002). */
export function zeroNulls(vs: Float64Array): Float64Array {
  return vs.map((v) => (Number.isFinite(v) ? v : 0));
}

/** A drawn series after `missingData`: its times, tops, band bases (null: none) and raw values. */
export interface MissingOut {
  readonly ts: Float64Array;
  readonly top: Float64Array;
  readonly base: Float64Array | null;
  readonly raw: Float64Array;
}

/**
 * `connect` and `gapAboveMs` on one drawn series (see the module comment): `top` its drawn values,
 * `base` its band's bottoms (null: none), `raw` its own values, all parallel to `ts`. A sample is
 * missing when its top or base is not finite. The input itself when nothing changes.
 */
export function missingData(
  ts: Float64Array,
  top: Float64Array,
  base: Float64Array | null,
  raw: Float64Array,
  nulls: NullsStyle,
  gapAboveMs: number | null,
): MissingOut {
  const n = Math.min(ts.length, top.length);
  const fin = (k: number): boolean =>
    Number.isFinite(top[k] ?? NaN) && (base === null || Number.isFinite(base[k] ?? NaN));
  const keep = new Uint8Array(n).fill(1);
  let dropped = false;
  if (nulls.mode === 'connect') {
    let k = 0;
    while (k < n) {
      if (fin(k)) {
        k += 1;
        continue;
      }
      let j = k;
      while (j < n && !fin(j)) j += 1;
      // The run k..j−1, bracketed by finite samples at k − 1 and j.
      if (k > 0 && j < n) {
        const span = (ts[j] ?? NaN) - (ts[k - 1] ?? NaN);
        if (nulls.belowMs === null || span < nulls.belowMs) {
          keep.fill(0, k, j);
          dropped = true;
        }
      }
      k = j;
    }
  }
  const g = gapAboveMs !== null && gapAboveMs > 0 ? gapAboveMs : null;
  let breaks = 0;
  let prev = -1;
  if (g !== null) {
    for (let k = 0; k < n; k++) {
      if (keep[k] === 0) continue;
      if (prev >= 0 && fin(prev) && fin(k) && (ts[k] ?? NaN) - (ts[prev] ?? NaN) > g) breaks += 1;
      prev = k;
    }
  }
  if (!dropped && breaks === 0) return { ts, top, base, raw };
  let len = breaks;
  for (let k = 0; k < n; k++) len += keep[k] ?? 0;
  const ots = new Float64Array(len);
  const otop = new Float64Array(len);
  const obase = base === null ? null : new Float64Array(len);
  const oraw = new Float64Array(len);
  let o = 0;
  prev = -1;
  for (let k = 0; k < n; k++) {
    if (keep[k] === 0) continue;
    const t = ts[k] ?? NaN;
    if (g !== null && prev >= 0 && fin(prev) && fin(k)) {
      const tp = ts[prev] ?? NaN;
      if (t - tp > g) {
        ots[o] = (tp + t) / 2;
        otop[o] = NaN;
        if (obase !== null) obase[o] = NaN;
        oraw[o] = NaN;
        o += 1;
      }
    }
    ots[o] = t;
    otop[o] = top[k] ?? NaN;
    if (obase !== null) obase[o] = base?.[k] ?? NaN;
    oraw[o] = raw[k] ?? NaN;
    o += 1;
    prev = k;
  }
  return { ts: ots, top: otop, base: obase, raw: oraw };
}

/** One join from (x0, y0) to (x1, y1), CSS px, x1 > x0. */
export interface Seg {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * The Fritsch–Carlson tangents (dy/dx) at both ends of each join of a chain: `linked[k]` says join
 * k starts where join k − 1 ends (they share that vertex's tangent).
 */
export function smoothTangents(
  segs: readonly Seg[],
  linked: readonly boolean[],
): { readonly m0: Float64Array; readonly m1: Float64Array } {
  const n = segs.length;
  const d = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const s = segs[k] as Seg;
    d[k] = (s.y1 - s.y0) / (s.x1 - s.x0);
  }
  const m0 = Float64Array.from(d);
  const m1 = Float64Array.from(d);
  for (let k = 1; k < n; k++) {
    if (linked[k] !== true) continue;
    const a = d[k - 1] ?? 0;
    const b = d[k] ?? 0;
    const m = a * b > 0 ? (a + b) / 2 : 0;
    m1[k - 1] = m;
    m0[k] = m;
  }
  for (let k = 0; k < n; k++) {
    const dk = d[k] ?? 0;
    if (dk === 0) continue;
    const a = (m0[k] ?? 0) / dk;
    const b = (m1[k] ?? 0) / dk;
    const s = a * a + b * b;
    if (!(s > 9)) continue;
    const tau = 3 / Math.sqrt(s);
    m0[k] = tau * a * dk;
    m1[k] = tau * b * dk;
    if (k > 0 && linked[k] === true) m1[k - 1] = m0[k] ?? 0;
    if (k + 1 < n && linked[k + 1] === true) m0[k + 1] = m1[k] ?? 0;
  }
  return { m0, m1 };
}

/** The steps a smooth join of width `dx` is cut into (1: straight). */
export function smoothSteps(dx: number): number {
  if (!(dx >= SMOOTH_MIN_PX)) return 1;
  return Math.min(SMOOTH_MAX_STEPS, Math.ceil(dx / SMOOTH_STEP_PX));
}

/** The cubic Hermite value at `s` ∈ [0, 1] of a join of width `dx` with end tangents m0, m1. */
export function hermite(y0: number, y1: number, m0: number, m1: number, dx: number, s: number) {
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  return h00 * y0 + h10 * dx * m0 + h01 * y1 + h11 * dx * m1;
}

/**
 * A line's path (`seriesPath` pieces) under `mode` (see the module comment): a step adds a corner
 * to each join between columns; smooth replaces each join with its curve's steps. Linear returns
 * the pieces themselves.
 */
export function interpolatePieces(
  pieces: readonly (readonly Pt[])[],
  mode: Interpolation,
): readonly (readonly Pt[])[] {
  if (mode === 'linear') return pieces;
  return pieces.map((piece) => {
    const p0 = piece[0];
    if (p0 === undefined || piece.length < 2) return piece;
    const out: Pt[] = [p0];
    if (mode === 'stepAfter' || mode === 'stepBefore') {
      for (let i = 1; i < piece.length; i++) {
        const a = piece[i - 1] as Pt;
        const b = piece[i] as Pt;
        if (b[0] > a[0]) out.push(mode === 'stepAfter' ? [b[0], a[1]] : [a[0], b[1]]);
        out.push(b);
      }
      return out;
    }
    // Smooth: the joins (segments across columns) and whether each follows the previous one.
    const segs: Seg[] = [];
    const linked: boolean[] = [];
    const segOf: number[] = [];
    let prevJoin = false;
    for (let i = 1; i < piece.length; i++) {
      const a = piece[i - 1] as Pt;
      const b = piece[i] as Pt;
      if (b[0] > a[0]) {
        linked.push(prevJoin);
        segOf.push(segs.length);
        segs.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
        prevJoin = true;
      } else {
        segOf.push(-1);
        prevJoin = false;
      }
    }
    const { m0, m1 } = smoothTangents(segs, linked);
    for (let i = 1; i < piece.length; i++) {
      const b = piece[i] as Pt;
      const k = segOf[i - 1] ?? -1;
      const s = segs[k];
      if (s !== undefined) {
        const dx = s.x1 - s.x0;
        const steps = smoothSteps(dx);
        for (let q = 1; q < steps; q++) {
          const f = q / steps;
          out.push([s.x0 + dx * f, hermite(s.y0, s.y1, m0[k] ?? 0, m1[k] ?? 0, dx, f)]);
        }
      }
      out.push(b);
    }
    return out;
  });
}

/** One join of a fill's band: from x0 to x1 (CSS px), its top and bottom rows at each end. */
export interface BandJoin {
  readonly x0: number;
  readonly x1: number;
  readonly t0: number;
  readonly t1: number;
  readonly b0: number;
  readonly b1: number;
}

/**
 * A fill's band joins (`bandPolygons`, in order) under `mode`: a step holds the top and the base of
 * its start (`stepAfter`) or end (`stepBefore`) over the join; smooth cuts each join into the steps
 * of its top's and its base's curves (join k follows join k − 1 when it starts at its end).
 */
export function interpolateJoins(
  joins: readonly BandJoin[],
  mode: Interpolation,
): readonly BandJoin[] {
  switch (mode) {
    case 'linear':
      return joins;
    case 'stepAfter':
      return joins.map((j) => ({ ...j, t1: j.t0, b1: j.b0 }));
    case 'stepBefore':
      return joins.map((j) => ({ ...j, t0: j.t1, b0: j.b1 }));
    case 'smooth':
      break;
  }
  const linked = joins.map((j, k) => {
    const p = joins[k - 1];
    return p !== undefined && p.x1 === j.x0 && p.t1 === j.t0 && p.b1 === j.b0;
  });
  const tops = smoothTangents(
    joins.map((j) => ({ x0: j.x0, y0: j.t0, x1: j.x1, y1: j.t1 })),
    linked,
  );
  const bases = smoothTangents(
    joins.map((j) => ({ x0: j.x0, y0: j.b0, x1: j.x1, y1: j.b1 })),
    linked,
  );
  const out: BandJoin[] = [];
  joins.forEach((j, k) => {
    const dx = j.x1 - j.x0;
    const steps = smoothSteps(dx);
    if (steps === 1) {
      out.push(j);
      return;
    }
    const top = (f: number): number => hermite(j.t0, j.t1, tops.m0[k] ?? 0, tops.m1[k] ?? 0, dx, f);
    const bot = (f: number): number =>
      hermite(j.b0, j.b1, bases.m0[k] ?? 0, bases.m1[k] ?? 0, dx, f);
    let x = j.x0;
    let t = j.t0;
    let b = j.b0;
    for (let q = 1; q <= steps; q++) {
      const f = q / steps;
      const last = q === steps;
      const nx = last ? j.x1 : j.x0 + dx * f;
      const nt = last ? j.t1 : top(f);
      const nb = last ? j.b1 : bot(f);
      out.push({ x0: x, x1: nx, t0: t, t1: nt, b0: b, b1: nb });
      x = nx;
      t = nt;
      b = nb;
    }
  });
  return out;
}
