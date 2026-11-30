/**
 * `style-draw.json` (#406; T27-010, `unit:style-geometry`, T27 §10 S7): the draw-style geometry of
 * `vis/drawStyle.ts` (`seriesPath`, `dashRuns`, `dotCentres`, `loneCentres`, `showsPoints`,
 * `barRects`), which `dash-scene::draw_style` must equal on the same inputs (`tests/draw_style.rs`).
 *
 * Path cases: sparse samples, a dense column, NaN breaks with a lone sample, the joins past both
 * edges, a pinned axis, and every series of the gallery's `line-styles`, `line-dots` and
 * `line-points` at the gallery plot. Each path row also holds its dashes ([8, 4] and the page's
 * own), dots (width 2) and `auto` points (size 5). Bar cases: each alignment, a stacked base, a
 * floor off zero, the edges, a lone sample, a dense series, and the gallery's `line-bars` stack.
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
interface Bar {
  width: number;
  align: 'before' | 'centre' | 'after';
}
interface Path {
  pieces: Pt[][];
  points: Pt[];
  count: number;
  spanPx: number;
}
interface SeriesIn {
  timestamps: Float64Array;
  values: Float64Array;
}

interface DrawSources {
  seriesPath: (ts: Float64Array, vs: Float64Array, w: Window, plot: Plot, d: Domain) => Path;
  dashRuns: (pieces: readonly (readonly Pt[])[], on: number, off: number) => Pt[][];
  dotCentres: (pieces: readonly (readonly Pt[])[], width: number) => Pt[];
  loneCentres: (pieces: readonly (readonly Pt[])[]) => Pt[];
  showsPoints: (mode: string, path: Path, size: number) => boolean;
  barRects: (
    ts: Float64Array,
    vs: Float64Array,
    base: Float64Array | null,
    w: Window,
    plot: Plot,
    d: Domain,
    bar: Bar,
  ) => { x: number; y: number; w: number; h: number }[];
  stackSeries: (
    s: readonly SeriesIn[],
    styles: (key: string) => { stack: { mode: 'normal'; group: string } },
  ) => { series: readonly SeriesIn[]; bases: readonly (Float64Array | null)[] };
  galleryEntries: (w: Window, seed?: number) => { id: string; data: unknown }[];
}

async function load(root: string): Promise<DrawSources> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(root, 'src', p)).href)) as Record<string, unknown>;
  const parts = await Promise.all(['vis/drawStyle.ts', 'vis/style.ts', 'dev/gallery.ts'].map(mod));
  return Object.assign({}, ...parts) as DrawSources;
}

const f64 = (a: readonly number[] | Float64Array): Float64Array => Float64Array.from(a);
const PLOT: Plot = { x: 10, y: 0, width: 100, height: 100 };
const W: Window = { fromMs: 0, toMs: 100 };
const D100: Domain = { min: 0, max: 100 };
/** The gallery plot at 1118×240 (`style-bands.json`'s stacked page). */
const GALLERY_PLOT: Plot = { x: 52, y: 8, width: 1058, height: 206 };

function gallerySeries(s: DrawSources, win: Window, id: string): SeriesIn[] {
  const e = s.galleryEntries(win).find((x) => x.id === id);
  const d = e?.data as { kind: string; series?: SeriesIn[] } | undefined;
  return d?.kind === 'series' ? (d.series ?? []) : [];
}

function pathCase(
  s: DrawSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    v: readonly number[] | Float64Array;
    window?: Window;
    plot?: Plot;
    domain: Domain;
    dash?: readonly [number, number];
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(o.t);
  const v = f64(o.v);
  const path = s.seriesPath(t, v, window, plot, o.domain);
  const dash = o.dash ?? [8, 4];
  return {
    case: name,
    t: Array.from(t),
    v: Array.from(v),
    window,
    plot,
    domain: o.domain,
    pieces: path.pieces,
    points: path.points,
    count: path.count,
    spanPx: path.spanPx,
    dash,
    runs: s.dashRuns(path.pieces, dash[0], dash[1]),
    dots: s.dotCentres(path.pieces, 2),
    lone: s.loneCentres(path.pieces),
    autoPoints: s.showsPoints('auto', path, 5),
  };
}

function barCase(
  s: DrawSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    v: readonly number[] | Float64Array;
    base?: readonly number[] | Float64Array | null;
    window?: Window;
    plot?: Plot;
    domain: Domain;
    bar: Bar;
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(o.t);
  const v = f64(o.v);
  const base = o.base === undefined || o.base === null ? null : f64(o.base);
  return {
    case: name,
    t: Array.from(t),
    v: Array.from(v),
    base: base === null ? null : Array.from(base),
    window,
    plot,
    domain: o.domain,
    bar: o.bar,
    rects: s.barRects(t, v, base, window, plot, o.domain, o.bar),
  };
}

export async function styleDrawRows(root: string, win: Window): Promise<unknown[]> {
  const s = await load(root);
  const centre: Bar = { width: 0.8, align: 'centre' };
  const rows: unknown[] = [
    pathCase(s, 'sparse', { t: [10, 20, 30], v: [50, 60, 40], domain: D100 }),
    pathCase(s, 'dense-column', {
      t: [10, 10.2, 10.5, 10.8, 20],
      v: [50, 90, 10, 40, 45],
      domain: D100,
    }),
    pathCase(s, 'breaks', {
      t: [10, 20, 30, 40, 50, 60],
      v: [10, 20, NaN, 30, NaN, 35],
      domain: D100,
    }),
    pathCase(s, 'edges', { t: [-10, 50, 110], v: [0, 50, 100], domain: D100 }),
    pathCase(s, 'edges-across', { t: [-10, 110], v: [20, 80], domain: D100 }),
    pathCase(s, 'pinned', {
      t: [5, 15, 25, 35, 45],
      v: [20, 100, 60, 130, -40],
      domain: { min: 40, max: 80 },
      dash: [3, 7],
    }),
    pathCase(s, 'corner-dash', { t: [10, 13, 40], v: [0, 100, 0], domain: D100, dash: [5, 5] }),
  ];
  const pages: readonly (readonly [string, readonly [number, number] | undefined])[] = [
    ['line-styles', [8, 4]],
    ['line-dots', undefined],
    ['line-points', undefined],
  ];
  for (const [id, dash] of pages) {
    gallerySeries(s, win, id).forEach((x, k) => {
      rows.push(
        pathCase(s, `gallery-${id}-${String(k)}`, {
          t: x.timestamps,
          v: x.values,
          window: win,
          plot: GALLERY_PLOT,
          domain: { min: 0, max: 1000 },
          ...(dash === undefined ? {} : { dash }),
        }),
      );
    });
  }
  const ts = [20, 40, 60];
  const vs = [50, 100, 25];
  rows.push(
    barCase(s, 'bars-centre', { t: ts, v: vs, domain: D100, bar: centre }),
    barCase(s, 'bars-before', { t: ts, v: vs, domain: D100, bar: { width: 0.5, align: 'before' } }),
    barCase(s, 'bars-after', { t: ts, v: vs, domain: D100, bar: { width: 1, align: 'after' } }),
    barCase(s, 'bars-stacked', { t: ts, v: vs, base: [25, 50, NaN], domain: D100, bar: centre }),
    barCase(s, 'bars-floor', { t: ts, v: vs, domain: { min: 30, max: 90 }, bar: centre }),
    barCase(s, 'bars-negative', {
      t: ts,
      v: [-10, 20, NaN],
      domain: { min: -20, max: 20 },
      bar: centre,
    }),
    barCase(s, 'bars-edges', { t: [-5, 50, 102], v: [10, 20, 30], domain: D100, bar: centre }),
    barCase(s, 'bars-lone', { t: [50], v: [40], domain: D100, bar: centre }),
    barCase(s, 'bars-dense', {
      t: Array.from({ length: 450 }, (_, k) => (k * 100) / 450),
      v: Array.from({ length: 450 }, (_, k) => ((k * 37) % 23) - 5),
      domain: { min: -10, max: 20 },
      bar: centre,
    }),
  );
  const stacked = s.stackSeries(gallerySeries(s, win, 'line-bars'), () => ({
    stack: { mode: 'normal', group: 'A' },
  }));
  stacked.series.forEach((x, k) => {
    rows.push(
      barCase(s, `gallery-line-bars-${String(k)}`, {
        t: x.timestamps,
        v: x.values,
        base: stacked.bases[k] ?? null,
        window: win,
        plot: GALLERY_PLOT,
        domain: { min: 0, max: 2500 },
        bar: centre,
      }),
    );
  });
  return rows;
}
