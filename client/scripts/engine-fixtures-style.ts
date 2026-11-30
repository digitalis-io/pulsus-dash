/**
 * `style-stack.json` and `style-bands.json` (#405; T27-010, `unit:style-geometry`): the stacks of
 * `vis/style.ts` (`stackSeries`) and the band polygons, scheme pieces and hue turns of
 * `canvas2d/fill.ts`, which `dash-scene::style` must equal on the same inputs (`tests/style.rs`).
 *
 * Stack cases: groups apart, a missing sample, percent shares, a sum of 0, negative piles, a
 * series changing pile, an unstacked series beside a stack, and the gallery's `line-stacked` and
 * `line-percent` data. Band cases: a flat and a stacked join, a change of pile, a pinned axis with
 * the line above and below the plot, gaps (a NaN top, a NaN base, a NaN inside a column), the
 * joins across both plot edges, and every series of the gallery's `line-stacked` at the gallery
 * plot; scheme pieces with thresholds above and below; the hue turn of every series colour.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Window } from './engine-fixtures.ts';

interface SeriesIn {
  key: string;
  labels: Record<string, string>;
  timestamps: Float64Array;
  values: Float64Array;
}
type Stack = { mode: 'normal' | 'percent'; group: string } | null;
interface Stacked {
  series: readonly SeriesIn[];
  bases: readonly (Float64Array | null)[];
  raw: readonly Float64Array[];
}
interface Plot {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Pt = readonly [number, number];
interface Line {
  value: number;
  state: 'watch' | 'degraded' | 'failing';
  label: string;
}

interface StyleSources {
  stackSeries: (s: readonly SeriesIn[], styles: (key: string) => { stack: Stack }) => Stacked;
  bandPolygons: (
    ts: Float64Array,
    top: Float64Array,
    base: Float64Array | null,
    w: Window,
    plot: Plot,
    domain: { min: number; max: number },
  ) => Pt[][];
  schemePieces: (
    polys: readonly (readonly Pt[])[],
    lines: readonly Line[],
    direction: 'above' | 'below',
    plot: Plot,
    domain: { min: number; max: number },
  ) => { poly: Pt[]; state: string | null }[];
  hueShift: (hex: string, deg: number) => string;
  HUE_TURN: number;
  galleryEntries: (w: Window, seed?: number) => { id: string; data: unknown }[];
  themeColours: (t: string) => { series: readonly string[] };
}

async function load(root: string): Promise<StyleSources> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(root, 'src', p)).href)) as Record<string, unknown>;
  const parts = await Promise.all(
    ['vis/style.ts', 'engine/canvas2d/fill.ts', 'dev/gallery.ts', 'engine/canvas2d/palette.ts'].map(
      mod,
    ),
  );
  return Object.assign({}, ...parts) as StyleSources;
}

const f64 = (a: readonly number[]): Float64Array => Float64Array.from(a);
const arr = (a: Float64Array | null | undefined): number[] | null =>
  a === null || a === undefined ? null : Array.from(a);

function series(key: string, t: readonly number[], v: readonly number[]): SeriesIn {
  return { key, labels: { s: key }, timestamps: f64(t), values: f64(v) };
}

const key = (k: number): string => k.toString(16).padStart(16, '0');

/** One stack case: the series with their stacks, and `stackSeries`'s output for each. */
function stackCase(
  s: StyleSources,
  name: string,
  input: readonly { s: SeriesIn; stack: Stack }[],
): unknown {
  const stacks = new Map(input.map((x) => [x.s.key, x.stack]));
  const out = s.stackSeries(
    input.map((x) => x.s),
    (k) => ({ stack: stacks.get(k) ?? null }),
  );
  return {
    case: name,
    series: input.map((x) => ({
      t: Array.from(x.s.timestamps),
      v: Array.from(x.s.values),
      stack: x.stack,
    })),
    out: out.series.map((o, k) => ({
      t: Array.from(o.timestamps),
      top: Array.from(o.values),
      base: arr(out.bases[k]),
      raw: arr(out.raw[k]),
    })),
  };
}

function gallerySeries(s: StyleSources, win: Window, id: string): SeriesIn[] {
  const e = s.galleryEntries(win).find((x) => x.id === id);
  const d = e?.data as { kind: string; series?: SeriesIn[] } | undefined;
  return d?.kind === 'series' ? (d.series ?? []) : [];
}

export async function styleStackRows(root: string, win: Window): Promise<unknown[]> {
  const s = await load(root);
  const normal: Stack = { mode: 'normal', group: 'A' };
  const percent: Stack = { mode: 'percent', group: 'A' };
  const b: Stack = { mode: 'normal', group: 'B' };
  const rows = [
    stackCase(s, 'groups', [
      { s: series(key(1), [0, 1, 2], [1, 2, 3]), stack: normal },
      { s: series(key(2), [0, 1, 2], [10, 20, 30]), stack: b },
      { s: series(key(3), [0, 1, 2], [5, 5, 5]), stack: normal },
    ]),
    stackCase(s, 'missing', [
      { s: series(key(1), [0, 2], [4, 6]), stack: normal },
      { s: series(key(2), [0, 1, 2], [1, 1, NaN]), stack: normal },
      { s: series(key(3), [0, 1, 2], [2, 2, 2]), stack: normal },
    ]),
    stackCase(s, 'percent', [
      { s: series(key(1), [0, 1, 2], [1, 0, 0.1]), stack: percent },
      { s: series(key(2), [0, 1, 2], [3, 0, 0.2]), stack: percent },
    ]),
    stackCase(s, 'negative', [
      { s: series(key(1), [0, 1], [5, -2]), stack: normal },
      { s: series(key(2), [0, 1], [-3, -4]), stack: normal },
      { s: series(key(3), [0, 1], [2, 1]), stack: normal },
    ]),
    stackCase(s, 'percent-negative', [
      { s: series(key(1), [0, 1], [3, Infinity]), stack: percent },
      { s: series(key(2), [0, 1], [-1, 2]), stack: percent },
    ]),
    stackCase(s, 'unstacked-beside', [
      { s: series(key(1), [0, 1], [1, 2]), stack: null },
      { s: series(key(2), [0, 1], [3, 4]), stack: normal },
      { s: series(key(3), [1, 2], [5, 6]), stack: normal },
    ]),
    stackCase(
      s,
      'gallery-line-stacked',
      gallerySeries(s, win, 'line-stacked').map((x) => ({ s: x, stack: normal })),
    ),
    stackCase(
      s,
      'gallery-line-percent',
      gallerySeries(s, win, 'line-percent').map((x) => ({ s: x, stack: percent })),
    ),
  ];
  return rows;
}

/** The gallery plot at 1118×240 with no value band (`layout.json`'s minimal band). */
const PLOT: Plot = { x: 10, y: 0, width: 100, height: 100 };
const W: Window = { fromMs: 0, toMs: 100 };

function bandCase(
  s: StyleSources,
  name: string,
  o: {
    t: readonly number[] | Float64Array;
    top: readonly number[] | Float64Array;
    base: readonly number[] | Float64Array | null;
    window?: Window;
    plot?: Plot;
    domain: { min: number; max: number };
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(Array.from(o.t));
  const top = f64(Array.from(o.top));
  const base = o.base === null ? null : f64(Array.from(o.base));
  return {
    case: name,
    t: Array.from(t),
    top: Array.from(top),
    base: arr(base),
    window,
    plot,
    domain: o.domain,
    polys: s.bandPolygons(t, top, base, window, plot, o.domain),
  };
}

export async function styleBandRows(root: string, win: Window): Promise<unknown[]> {
  const s = await load(root);
  const d100 = { min: 0, max: 100 };
  const rows: unknown[] = [
    bandCase(s, 'flat', { t: [10, 20], top: [50, 50], base: null, domain: d100 }),
    bandCase(s, 'stacked', {
      t: [10, 20, 30],
      top: [60, 80, 70],
      base: [20, 40, 30],
      domain: d100,
    }),
    bandCase(s, 'change-pile', {
      t: [10, 20, 30],
      top: [10, -10, 5],
      base: [0, 0, 0],
      domain: { min: -20, max: 20 },
    }),
    bandCase(s, 'pinned', {
      t: [5, 15, 25, 35, 45, 55],
      top: [20, 100, 60, 130, -40, 50],
      base: null,
      domain: { min: 40, max: 80 },
    }),
    bandCase(s, 'pinned-stacked', {
      t: [5, 15, 25],
      top: [90, 70, 30],
      base: [50, 45, 10],
      domain: { min: 40, max: 80 },
    }),
    bandCase(s, 'gaps', {
      t: [10, 15, 20, 30, 40, 40.5, 40.7, 50],
      top: [50, NaN, 50, 40, 30, NaN, 35, 45],
      base: [0, 0, 0, NaN, 0, 0, 0, 0],
      domain: d100,
    }),
    bandCase(s, 'edges', { t: [-10, 50, 110], top: [50, 70, 50], base: null, domain: d100 }),
    bandCase(s, 'edges-across', { t: [-10, 110], top: [20, 80], base: [0, 10], domain: d100 }),
  ];
  // The gallery's stacked page on the plot its frame draws at 1118×240 (tests/style.rs renders
  // the same page through `build`).
  const stacked = s.stackSeries(gallerySeries(s, win, 'line-stacked'), () => ({
    stack: { mode: 'normal', group: 'A' },
  }));
  const plot: Plot = { x: 52, y: 8, width: 1058, height: 206 };
  stacked.series.forEach((x, k) => {
    rows.push(
      bandCase(s, `gallery-line-stacked-${String(k)}`, {
        t: x.timestamps,
        top: x.values,
        base: stacked.bases[k] ?? null,
        window: win,
        plot,
        domain: { min: 0, max: 2000 },
      }),
    );
  });
  const lines: Line[] = [
    { value: 80, state: 'watch', label: '' },
    { value: 95, state: 'failing', label: '' },
    { value: 60, state: 'degraded', label: '' },
  ];
  for (const direction of ['above', 'below'] as const) {
    const polys = s.bandPolygons(f64([10, 20, 30]), f64([100, 70, 90]), null, W, PLOT, d100);
    rows.push({
      case: `scheme-${direction}`,
      lines,
      direction,
      plot: PLOT,
      domain: d100,
      polys,
      pieces: s.schemePieces(polys, lines, direction, PLOT, d100),
    });
  }
  const colours = ['dark', 'light'].flatMap((t) => s.themeColours(t).series);
  rows.push({
    case: 'hue',
    turns: colours.flatMap((c) =>
      [s.HUE_TURN, -s.HUE_TURN, 0].map((deg) => ({ in: c, deg, out: s.hueShift(c, deg) })),
    ),
  });
  return rows;
}
