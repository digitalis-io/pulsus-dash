/**
 * `style-interp.json` (#407; T27-010, `unit:style-geometry`, T27 §10 S1 and S7): the interpolation
 * and missing-data geometry of `vis/interpolation.ts` (`interpolatePieces`, `smoothTangents`,
 * `missingData`, `zeroNulls`) and the interpolated fill (`canvas2d/fill.ts` `bandPolygons` with a
 * mode), which `dash-scene::interpolation` and `dash-scene::style::band_polygons_in` must equal on
 * the same inputs (`tests/interpolation.rs`).
 *
 * Path rows (`kind: "path"`): a series' path (`seriesPath`) and its pieces under each mode, for
 * the 0, 10, 0, 10 fixture at 1 min, a dense column, NaN breaks, the joins past both edges, a
 * steep run (the circle cut), joins under 4 px, and every series of the gallery's `line-step` and
 * `line-smooth`. Band rows (`kind: "band"`): `bandPolygons` under each mode, floor and stacked.
 * Tangent rows (`kind: "tangents"`). Missing rows (`kind: "missing"`): `missingData` for connect
 * (below a span and always), break-above, both, over a stacked base, and the gallery's
 * `line-missing`; with `zeroNulls` of the values.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Window } from './engine-fixtures.ts';

interface Plot {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Pt = readonly [number, number];
interface Domain {
  min: number;
  max: number;
}
type Mode = 'linear' | 'smooth' | 'stepBefore' | 'stepAfter';
type Nulls = { mode: 'gap' | 'zero' } | { mode: 'connect'; belowMs: number | null };
interface Seg {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface SeriesIn {
  timestamps: Float64Array;
  values: Float64Array;
}

interface InterpSources {
  seriesPath: (
    ts: Float64Array,
    vs: Float64Array,
    w: Window,
    plot: Plot,
    d: Domain,
  ) => { pieces: Pt[][] };
  interpolatePieces: (pieces: readonly (readonly Pt[])[], mode: Mode) => readonly (readonly Pt[])[];
  smoothTangents: (
    segs: readonly Seg[],
    linked: readonly boolean[],
  ) => { m0: Float64Array; m1: Float64Array };
  missingData: (
    ts: Float64Array,
    top: Float64Array,
    base: Float64Array | null,
    raw: Float64Array,
    nulls: Nulls,
    gapAboveMs: number | null,
  ) => { ts: Float64Array; top: Float64Array; base: Float64Array | null; raw: Float64Array };
  zeroNulls: (vs: Float64Array) => Float64Array;
  bandPolygons: (
    ts: Float64Array,
    top: Float64Array,
    base: Float64Array | null,
    w: Window,
    plot: Plot,
    d: Domain,
    mode?: Mode,
  ) => Pt[][];
  galleryEntries: (w: Window, seed?: number) => { id: string; data: unknown }[];
}

async function load(root: string): Promise<InterpSources> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(root, 'src', p)).href)) as Record<string, unknown>;
  const parts = await Promise.all(
    ['vis/drawStyle.ts', 'vis/interpolation.ts', 'engine/canvas2d/fill.ts', 'dev/gallery.ts'].map(
      mod,
    ),
  );
  return Object.assign({}, ...parts) as InterpSources;
}

const MODES: readonly Mode[] = ['linear', 'stepAfter', 'stepBefore', 'smooth'];
const f64 = (a: readonly number[] | Float64Array): Float64Array => Float64Array.from(a);
/** A fixture number: NaN and ±∞ as strings (the Rust `fixture::num` reads them back). */
const num = (x: number): number | string =>
  Number.isNaN(x) ? 'NaN' : x === Infinity ? 'Infinity' : x === -Infinity ? '-Infinity' : x;
const nums = (a: Float64Array | null): (number | string)[] | null =>
  a === null ? null : Array.from(a, num);
const PLOT: Plot = { x: 10, y: 0, width: 100, height: 100 };
const W: Window = { fromMs: 0, toMs: 100 };
const D100: Domain = { min: 0, max: 100 };
/** The gallery plot at 1118×240 (`style-draw.json`'s pages). */
const GALLERY_PLOT: Plot = { x: 52, y: 8, width: 1058, height: 206 };

function gallerySeries(s: InterpSources, win: Window, id: string): SeriesIn[] {
  const e = s.galleryEntries(win).find((x) => x.id === id);
  const d = e?.data as { kind: string; series?: SeriesIn[] } | undefined;
  return d?.kind === 'series' ? (d.series ?? []) : [];
}

function pathCase(
  s: InterpSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    v: readonly number[] | Float64Array;
    window?: Window;
    plot?: Plot;
    domain: Domain;
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(o.t);
  const v = f64(o.v);
  const path = s.seriesPath(t, v, window, plot, o.domain);
  return {
    kind: 'path',
    case: name,
    t: Array.from(t, num),
    v: Array.from(v, num),
    window,
    plot,
    domain: o.domain,
    pieces: path.pieces,
    modes: Object.fromEntries(MODES.map((m) => [m, s.interpolatePieces(path.pieces, m)])),
  };
}

function bandCase(
  s: InterpSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    top: readonly number[] | Float64Array;
    base: readonly number[] | Float64Array | null;
    window?: Window;
    plot?: Plot;
    domain: Domain;
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(o.t);
  const top = f64(o.top);
  const base = o.base === null ? null : f64(o.base);
  return {
    kind: 'band',
    case: name,
    t: Array.from(t, num),
    top: Array.from(top, num),
    base: nums(base),
    window,
    plot,
    domain: o.domain,
    modes: Object.fromEntries(
      MODES.map((m) => [m, s.bandPolygons(t, top, base, window, plot, o.domain, m)]),
    ),
  };
}

function tangentCase(s: InterpSources, name: string, segs: Seg[], linked: boolean[]): unknown {
  const { m0, m1 } = s.smoothTangents(segs, linked);
  return { kind: 'tangents', case: name, segs, linked, m0: Array.from(m0), m1: Array.from(m1) };
}

function missingCase(
  s: InterpSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    top: readonly number[] | Float64Array;
    base?: readonly number[] | null;
    nulls: Nulls;
    gapAboveMs: number | null;
  },
): unknown {
  const t = f64(o.t);
  const top = f64(o.top);
  const base = o.base === undefined || o.base === null ? null : f64(o.base);
  const out = s.missingData(t, top, base, top, o.nulls, o.gapAboveMs);
  return {
    kind: 'missing',
    case: name,
    t: Array.from(t, num),
    top: Array.from(top, num),
    base: nums(base),
    nulls: o.nulls,
    gapAboveMs: o.gapAboveMs,
    out: { ts: nums(out.ts), top: nums(out.top), base: nums(out.base), raw: nums(out.raw) },
    zero: nums(s.zeroNulls(top)),
  };
}

export async function styleInterpRows(root: string, win: Window): Promise<unknown[]> {
  const s = await load(root);
  const MIN = 60_000;
  const rows: unknown[] = [
    pathCase(s, 'zigzag-1min', {
      t: [0, MIN, 2 * MIN, 3 * MIN],
      v: [0, 10, 0, 10],
      window: { fromMs: 0, toMs: 4 * MIN },
      plot: { x: 0, y: 0, width: 240, height: 10 },
      domain: { min: 0, max: 10 },
    }),
    pathCase(s, 'sparse', { t: [10, 20, 30, 50], v: [50, 60, 40, 45], domain: D100 }),
    pathCase(s, 'dense-column', {
      t: [10, 10.2, 10.5, 10.8, 20, 40],
      v: [50, 90, 10, 40, 45, 70],
      domain: D100,
    }),
    pathCase(s, 'breaks', {
      t: [10, 20, 30, 40, 50, 60, 70],
      v: [10, 20, NaN, 30, NaN, 35, 50],
      domain: D100,
    }),
    pathCase(s, 'edges', { t: [-10, 50, 110], v: [0, 50, 100], domain: D100 }),
    pathCase(s, 'steep', { t: [10, 11, 60, 90], v: [0, 1, 100, 100], domain: D100 }),
    pathCase(s, 'narrow', { t: [10, 13, 16, 19], v: [0, 100, 0, 100], domain: D100 }),
  ];
  for (const id of ['line-step', 'line-smooth']) {
    gallerySeries(s, win, id).forEach((x, k) => {
      rows.push(
        pathCase(s, `gallery-${id}-${String(k)}`, {
          t: x.timestamps,
          v: x.values,
          window: win,
          plot: GALLERY_PLOT,
          domain: { min: 0, max: 400 },
        }),
      );
    });
  }
  rows.push(
    bandCase(s, 'band-floor', {
      t: [10, 30, 50, 80],
      top: [20, 80, 40, 60],
      base: null,
      domain: D100,
    }),
    bandCase(s, 'band-stacked', {
      t: [10, 30, 50, 80],
      top: [60, 90, 70, 75],
      base: [20, 40, 30, 50],
      domain: D100,
    }),
    bandCase(s, 'band-cross', {
      t: [10, 40, 70],
      top: [10, -10, 5],
      base: [0, 0, 0],
      domain: { min: -20, max: 20 },
    }),
    bandCase(s, 'band-gaps-edges', {
      t: [-10, 20, 30, 40, 60, 110],
      top: [50, 70, NaN, 30, 60, 40],
      base: null,
      domain: D100,
    }),
  );
  gallerySeries(s, win, 'line-step').forEach((x, k) => {
    rows.push(
      bandCase(s, `gallery-line-step-band-${String(k)}`, {
        t: x.timestamps,
        top: x.values,
        base: null,
        window: win,
        plot: GALLERY_PLOT,
        domain: { min: 0, max: 80 },
      }),
    );
  });
  rows.push(
    tangentCase(
      s,
      'chain',
      [
        { x0: 0, y0: 0, x1: 1, y1: 1 },
        { x0: 1, y0: 1, x1: 2, y1: 3 },
        { x0: 2, y0: 3, x1: 3, y1: 2 },
        { x0: 5, y0: 2, x1: 6, y1: 2 },
      ],
      [false, true, true, false],
    ),
    tangentCase(
      s,
      'steep',
      [
        { x0: 0, y0: 0, x1: 1, y1: 1 },
        { x0: 1, y0: 1, x1: 2, y1: 101 },
        { x0: 2, y0: 101, x1: 3, y1: 102 },
      ],
      [false, true, true],
    ),
  );
  const S = 1000;
  const ts = [0, 10 * S, 20 * S, 30 * S, 60 * S, 90 * S, 120 * S, 150 * S, 400 * S];
  const vs = [1, NaN, NaN, 2, 3, NaN, NaN, 4, 5];
  rows.push(
    missingCase(s, 'connect-below', {
      t: ts,
      top: vs,
      nulls: { mode: 'connect', belowMs: 60_000 },
      gapAboveMs: null,
    }),
    missingCase(s, 'connect-always', {
      t: ts,
      top: vs,
      nulls: { mode: 'connect', belowMs: null },
      gapAboveMs: null,
    }),
    missingCase(s, 'gap-above', { t: ts, top: vs, nulls: { mode: 'gap' }, gapAboveMs: 100_000 }),
    missingCase(s, 'connect-and-gap', {
      t: ts,
      top: vs,
      nulls: { mode: 'connect', belowMs: null },
      gapAboveMs: 100_000,
    }),
    missingCase(s, 'stacked', {
      t: [0, 10 * S, 20 * S, 200 * S],
      top: [3, NaN, 5, 6],
      base: [1, NaN, 2, 2],
      nulls: { mode: 'connect', belowMs: null },
      gapAboveMs: 60_000,
    }),
    missingCase(s, 'edges', {
      t: [0, 1, 2, 3],
      top: [NaN, 1, 2, NaN],
      nulls: { mode: 'connect', belowMs: null },
      gapAboveMs: null,
    }),
  );
  gallerySeries(s, win, 'line-missing').forEach((x, k) => {
    rows.push(
      missingCase(s, `gallery-line-missing-${String(k)}`, {
        t: x.timestamps,
        top: x.values,
        nulls: { mode: 'connect', belowMs: 300_000 },
        gapAboveMs: 300_000,
      }),
    );
  });
  return rows;
}
