/**
 * `style-stack.json` and `style-bands.json` (#405; T27-010, `unit:style-geometry`): the stacks of
 * `vis/style.ts` (`stackSeries`) and the band polygons, scheme pieces and hue turns of
 * `canvas2d/fill.ts`, which `dash-scene::style` must equal on the same inputs (`tests/style.rs`).
 *
 * Stack cases: groups apart, a missing sample, a band, percent shares, a sum of 0, negative piles, a
 * series changing pile, a zero of a negated series on the pile below (#888), an unstacked series beside a stack, a stack on each axis (#565), and the gallery's `line-stacked` and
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
type Stack = { mode: 'normal' | 'percent' | 'band'; group: string } | null;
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
  stackSeries: (
    s: readonly SeriesIn[],
    styles: (key: string) => { stack: Stack; negateY?: boolean },
    right?: (key: string) => boolean,
  ) => Stacked;
  fillEnd: (domain: { min: number; max: number }, linear: boolean) => number;
  fillFloor: (end: number, plot: Plot, domain: { min: number; max: number }) => number;
  styleGroups: (
    spec: unknown,
    keys: readonly string[],
  ) => { side: 'left' | 'right'; series: readonly number[] }[];
  bandPolygons: (
    ts: Float64Array,
    top: Float64Array,
    base: Float64Array | null,
    w: Window,
    plot: Plot,
    domain: { min: number; max: number },
    mode?: 'linear',
    floor?: number,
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
  input: readonly { s: SeriesIn; stack: Stack; axis?: 'right'; negate?: true }[],
): unknown {
  const stacks = new Map(input.map((x) => [x.s.key, x.stack]));
  const negated = new Set(input.flatMap((x) => (x.negate === true ? [x.s.key] : [])));
  const right = new Set(input.flatMap((x) => (x.axis === undefined ? [] : [x.s.key])));
  const out = s.stackSeries(
    input.map((x) => x.s),
    (k) => ({ stack: stacks.get(k) ?? null, negateY: negated.has(k) }),
    (k) => right.has(k),
  );
  return {
    case: name,
    series: input.map((x) => ({
      t: Array.from(x.s.timestamps),
      v: Array.from(x.s.values),
      ...(x.axis === undefined ? {} : { axis: x.axis }),
      ...(x.negate === undefined ? {} : { negate: true }),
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

/**
 * `style-groups.json` (#565, T27-010): the series drawn together (`vis/style.ts` `styleGroups`), which
 * `dash-scene::style_groups` must equal: by side and style, the panel's own look first, an own style
 * equal to it in its group.
 */
export async function styleGroupRows(root: string): Promise<unknown[]> {
  const s = await load(root);
  const auto = { fill: 'auto', stack: null, points: 'auto' };
  const bars = { ...auto, draw: 'bars' };
  const dash = { own: { ...auto, dash: [8, 4] } };
  const plain = (width: number): object => ({
    axis: 'right',
    own: { fill: null, stack: null, points: 'never', width },
  });
  const written = {
    ...{ fill: 'auto', stack: null, draw: 'line', width: 1.5, points: 'auto', pointSize: 5 },
    ...{ interpolation: 'linear', nulls: { mode: 'gap' }, gapAboveMs: null },
  };
  const right = { axis: 'right' };
  const row = (name: string, style: unknown, series: readonly object[]): unknown => {
    const spec = {
      kind: 'line',
      unit: { kind: 'none' },
      style,
      axes: [{ side: 'left' }, { side: 'right' }],
      seriesStyle: Object.fromEntries(
        series.flatMap((x, i) => (Object.keys(x).length === 0 ? [] : [[key(i + 1), x]])),
      ),
    };
    const groups = s.styleGroups(
      spec,
      series.map((_, i) => key(i + 1)),
    );
    return {
      case: name,
      style,
      series,
      groups: groups.map((g) => ({ side: g.side, series: g.series })),
    };
  };
  return [
    row('left-right-own', auto, [{}, dash, { own: bars }, right, dash]),
    row('own-as-the-panel', auto, [{}, { own: written }, { axis: 'hidden' }]),
    row('bars-with-a-plain-right-line', { ...bars, width: 2 }, [{}, right, plain(3), plain(2)]),
    row('all-right', bars, [right, right]),
    row('the-panel-group-first', auto, [dash, {}, { own: bars }, dash]),
  ];
}

export async function styleStackRows(root: string, win: Window): Promise<unknown[]> {
  const s = await load(root);
  const normal: Stack = { mode: 'normal', group: 'A' };
  const percent: Stack = { mode: 'percent', group: 'A' };
  const band: Stack = { mode: 'band', group: 'range' };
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
    // A range: each filled as far as the first, whatever its sign; a time that one of them hasn't.
    stackCase(s, 'band', [
      { s: series(key(1), [0, 1, 2], [5, 2, NaN]), stack: band },
      { s: series(key(2), [0, 1, 2], [1, 1, 1]), stack: null },
      { s: series(key(3), [0, 1, 2, 3], [-3, 2, 1, 0]), stack: band },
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
    // #565 (T27-004): the series of each axis pile apart.
    stackCase(s, 'per-axis', [
      { s: series(key(1), [0, 1], [1, 2]), stack: normal },
      { s: series(key(2), [0, 1], [30, 60]), stack: normal, axis: 'right' },
      { s: series(key(3), [0, 1], [3, 2]), stack: normal },
      { s: series(key(4), [0, 1], [-5, 10]), stack: normal, axis: 'right' },
    ]),
    stackCase(s, 'per-axis-percent', [
      { s: series(key(1), [0, 1], [1, 2]), stack: percent },
      { s: series(key(2), [0, 1], [30, 60]), stack: percent, axis: 'right' },
      { s: series(key(3), [0, 1], [3, 2]), stack: percent },
      { s: series(key(4), [0, 1], [10, 0]), stack: percent, axis: 'right' },
    ]),
    // #888 (T27-005): the values drawn of the negated ones: a 0 stays on the pile below, also with a gap.
    ...(['normal', 'percent'] as const).map((mode) =>
      stackCase(s, `mirrored-zero-${mode}`, [
        { s: series(key(1), [0, 1, 2], [4, 0, 4]), stack: { mode, group: 'A' } },
        { s: series(key(2), [0, 1, 2], [-5, -5, -5]), stack: { mode, group: 'A' }, negate: true },
        { s: series(key(3), [0, 1, 2], [-2, 0, NaN]), stack: { mode, group: 'A' }, negate: true },
        { s: series(key(4), [0, 1, 2], [0, 3, 0]), stack: { mode, group: 'A' }, negate: true },
      ]),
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
    /** An unstacked band on such an axis: it ends at `fillFloor`. */
    linear?: boolean;
  },
): unknown {
  const window = o.window ?? W;
  const plot = o.plot ?? PLOT;
  const t = f64(Array.from(o.t));
  const top = f64(Array.from(o.top));
  const base = o.base === null ? null : f64(Array.from(o.base));
  const floor =
    o.linear === undefined ? undefined : s.fillFloor(s.fillEnd(o.domain, o.linear), plot, o.domain);
  return {
    case: name,
    t: Array.from(t),
    top: Array.from(top),
    base: arr(base),
    window,
    plot,
    domain: o.domain,
    ...(floor === undefined ? {} : { linear: o.linear, floor }),
    polys: s.bandPolygons(t, top, base, window, plot, o.domain, 'linear', floor),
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
    // #888 (T27-003): an unstacked fill ends at zero, or at the end of the axis nearest to it.
    ...(
      [
        ['zero-inside', -40, 80, true],
        ['zero-at-the-bottom', 0, 80, true],
        ['above-zero', 10, 80, true],
        ['below-zero', -80, -10, true],
        ['zero-at-the-top', -80, 0, true],
        ['no-linear-axis', -2, 3, false],
      ] as const
    ).map(([name, min, max, linear]) =>
      bandCase(s, name, {
        t: [10, 20, 30, 40],
        top: [max / 2, min / 2, min - 10, max + 10],
        base: null,
        domain: { min, max },
        linear,
      }),
    ),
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
