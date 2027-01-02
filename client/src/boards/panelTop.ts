/**
 * The highest series of a board's panel, cut out of what the browser has (VIZ-153, T07-044): nothing is asked for anew. The
 * view is planned over all of them first, so every line keeps its colour, its axis and its name whatever is left out. Each query
 * has a top of its own. What becomes one, a stack's rest or a range, is of series that are drawn alike (`standingsOf`).
 */
import type { DataPanelSpec } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { FieldFormats, SeriesStyle, VisSpec } from '../engine/api';
import { OTHER_COLOUR } from '../engine/canvas2d/seriesColour';
import type { FieldSources } from '../vis/fields';
import { hasValue, ranked } from '../vis/highest';
import {
  drawnOrder,
  otherKey,
  otherName,
  otherNamed,
  rangeOf,
  rangeStyles,
  sideKey,
  SIDES,
} from '../vis/madeUp';
import { sumAt } from '../vis/sides';
import {
  hasOwnStyles,
  plainOf,
  seriesSide,
  standingsOf,
  styleFor,
  styleOf,
  type Standing,
} from '../vis/style';
import { t } from '../i18n/t';
import type { PanelView } from './panelRun';
import { shownMarks } from './panelMarks';
import { mostOf, resolveShown, type Shown, type ShownOf } from './shown';
import { tp } from './t';

type FrameView = Extract<PanelView, { kind: 'frame' }>;

/** The series of `v` that can be cut; null: its kind isn't one of these. */
function seriesOf(v: PanelView): readonly SeriesFrame[] | null {
  if (v.kind !== 'frame' || v.volume === true || v.result.kind !== 'series') return null;
  return (v.vis === 'line' || v.vis === 'bars') && v.data.kind === 'series'
    ? v.result.series
    : null;
}

const refIn = (sources: FieldSources | undefined, key: string): string =>
  sources?.byKey?.get(key)?.ref ?? '';

type Queries = ReadonlyMap<string, readonly SeriesFrame[]>;
/** By the list, with the queries that it was of. */
const queries = new WeakMap<
  readonly SeriesFrame[],
  { readonly sources: FieldSources | undefined; readonly of: Queries }
>();

/** The series with a value, by query. */
function queriesOf(series: readonly SeriesFrame[], sources: FieldSources | undefined): Queries {
  const held = queries.get(series);
  if (held !== undefined && held.sources === sources) return held.of;
  const of = new Map<string, SeriesFrame[]>();
  for (const s of series) {
    if (!hasValue(s)) continue;
    const ref = refIn(sources, s.key);
    const mine = of.get(ref);
    if (mine === undefined) of.set(ref, [s]);
    else mine.push(s);
  }
  queries.set(series, { sources, of });
  return of;
}

const orders = new WeakMap<readonly SeriesFrame[], readonly string[]>();

/** The keys of a query's series, the highest first: worked out only where some of them are left out. */
function orderOf(series: readonly SeriesFrame[]): readonly string[] {
  let of = orders.get(series);
  if (of === undefined) {
    of = ranked(series, 'mean').map((x) => x.s.key);
    orders.set(series, of);
  }
  return of;
}

/** By the list that is changed, then by how: a renderer is given the same list again. */
const made = new WeakMap<readonly SeriesFrame[], Map<string, readonly SeriesFrame[]>>();

/** How the lists of a view are changed. `id`: what it depends on. */
interface Change {
  readonly id: string;
  readonly of: (series: readonly SeriesFrame[]) => readonly SeriesFrame[];
}

function changed(series: readonly SeriesFrame[], { id, of }: Change): readonly SeriesFrame[] {
  let by = made.get(series);
  if (by === undefined) {
    by = new Map();
    made.set(series, by);
  }
  let out = by.get(id);
  if (out === undefined) {
    out = of(series);
    by.set(id, out);
  }
  return out;
}

const holders = new WeakMap<object, Map<string, object>>();

/** `x` with its series changed, the same one for the same. */
function withSeries<T extends { readonly series: readonly SeriesFrame[] }>(x: T, c: Change): T {
  let by = holders.get(x);
  if (by === undefined) {
    by = new Map();
    holders.set(x, by);
  }
  let out = by.get(c.id) as T | undefined;
  if (out === undefined) {
    out = { ...x, series: changed(x.series, c) };
    by.set(c.id, out);
  }
  return out;
}

function changedView(v: FrameView, c: Change, spec: VisSpec): FrameView {
  const { data, result, held } = v;
  if (data.kind !== 'series' || result.kind !== 'series') return v;
  return {
    ...v,
    spec,
    data: withSeries(data, c),
    result: withSeries(result, c),
    ...(held?.kind === 'series' ? { held: withSeries(held, c) } : {}),
  };
}

/** What a panel shows of `v`, and what is said of it; `of` null: there is nothing to choose. */
export function shownView(
  v: PanelView,
  asked: Shown,
  vis: DataPanelSpec['vis'],
  sources?: FieldSources,
): { readonly view: PanelView; readonly of: ShownOf | null } {
  const marks = shownMarks(v, asked, vis);
  if (marks !== null) return marks;
  const series = seriesOf(v);
  if (series === null || v.kind !== 'frame') return { view: v, of: null };
  const refs = [...queriesOf(series, sources).values()];
  const n = refs.reduce((sum, mine) => sum + mine.length, 0);
  if (n < 2) return { view: v, of: null };
  const { choices, shown } = resolveShown(vis, asked);
  const of = { shown, n, drawn: n, each: refs.length > 1, by: 'mean' as const, choices };
  if (shown === 'range') return { view: rangeView(v, sources, n), of };
  const most = mostOf(shown);
  if (most === null || refs.every((mine) => mine.length <= most)) return { view: v, of };
  const kept = refs.flatMap((mine) =>
    mine.length <= most ? mine.map((s) => s.key) : orderOf(mine).slice(0, most),
  );
  return { view: topView(v, kept), of: { ...of, drawn: kept.length } };
}

const isPositive = (x: number): boolean => Number.isFinite(x) && x >= 0;
const isNegative = (x: number): boolean => Number.isFinite(x) && x < 0;

/** What is left out of one pile: a stack of one axis, up or down, and the values of one sign, as those of two would make each other less. */
interface Part {
  readonly stack: string;
  readonly takes: (x: number) => boolean;
  /** One of its series: the part is drawn as that one is. */
  readonly like: string;
  readonly n: number;
  /** What it may be told from the others by, in the order that it is said. */
  readonly words: readonly string[];
}

const stackId = ({ side, stack, isMirrored }: Standing): string | null =>
  stack === null ? null : [side, stack.mode, stack.group, String(isMirrored)].join('\u0000');

/** What tells each of `all` from the others, in as few of its words as do; empty: it is the only one, or the one without the word. */
function toldApart(all: readonly (readonly string[])[]): readonly string[] {
  const said = all.map((): string[] => []);
  const isTold = (): boolean => new Set(said.map((x) => x.join('\u0000'))).size === all.length;
  for (let i = 0; i < (all[0]?.length ?? 0) && !isTold(); i++)
    if (new Set(all.map((words) => words[i])).size > 1)
      all.forEach((words, k) => said[k]?.push(words[i] ?? ''));
  return said.map((words) => words.filter((x) => x !== '').join(', '));
}

/** The parts of `series`, all of which are left out of a chart. `inside`: what the chart's window has of them, which is counted. */
function partsOf(
  series: readonly SeriesFrame[],
  at: ReadonlyMap<string, Standing>,
  inside: ReadonlyMap<string, SeriesFrame>,
): Part[] {
  const stacks = new Map<string, { of: Standing; series: SeriesFrame[] }>();
  for (const s of series) {
    const of = at.get(s.key);
    const id = of === undefined ? null : stackId(of);
    if (of === undefined || id === null) continue;
    const mine = stacks.get(id);
    if (mine === undefined) stacks.set(id, { of, series: [s] });
    else mine.series.push(s);
  }
  return [...stacks].flatMap(([stack, { of, series: mine }]) =>
    [isPositive, isNegative].flatMap((takes) => {
      const its = mine.filter((s) => s.values.some(takes));
      const [like] = its;
      if (like === undefined) return [];
      const seen = its.filter((s) => inside.get(s.key)?.values.some(takes) === true);
      const words = [
        tp(`range.axis.${of.side}`),
        t('chart.tooltip.stackedTotal.group', { group: of.stack?.group ?? '' }),
        of.stack?.mode === 'percent' ? t('chart.tooltip.stackedTotal.percent') : '',
        of.isMirrored ? tp('shown.mirrored') : '',
        takes === isNegative ? tp('shown.negative') : '',
      ];
      return [{ stack, takes, like: like.key, n: seen.length || its.length, words }];
    }),
  );
}

/** `v` with the series `kept` alone, and what the others add up to where they stand on each other. */
function topView(v: FrameView, kept: readonly string[]): FrameView {
  const { spec, result } = v;
  if (result.kind !== 'series') return v;
  const keep = new Set(kept);
  // Those read beside the window too: they come into it as it is moved.
  const widest = v.held?.kind === 'series' ? v.held.series : result.series;
  const at = standingsOf(
    spec,
    widest.map((s) => s.key),
  );
  const parts = partsOf(
    widest.filter((s) => !keep.has(s.key)),
    at,
    new Map(result.series.map((s) => [s.key, s])),
  );
  const told = toldApart(parts.map((p) => p.words));
  const of: Change['of'] = (series) => [
    ...series.filter((s) => keep.has(s.key)),
    ...parts.map(({ stack, takes, n }, i) => {
      const mine = series.filter((s) => {
        const its = keep.has(s.key) ? undefined : at.get(s.key);
        return its !== undefined && stackId(its) === stack;
      });
      const name = otherName(n, told[i]);
      return { ...otherNamed(sumAt(mine, takes), n), key: otherKey(i), name };
    }),
  ];
  const id = `top ${parts.map((p) => `${p.stack} ${p.words.join()} ${String(p.n)}`).join('|')} ${[...kept].sort().join(' ')}`;
  const next = withParts(spec, parts);
  const now = [...kept, ...parts.map((_, i) => otherKey(i))];
  return changedView(v, { id, of }, hasLeft(spec, [...at.keys()]) ? stayPlain(next, now) : next);
}

const hasLeft = (spec: VisSpec, keys: readonly string[]): boolean =>
  keys.some((key) => seriesSide(spec, key) === 'left');

/** `spec` of a chart that had lines on the left and has `keys` now: without any there, those on the right stay as plain as they were. */
function stayPlain(spec: VisSpec, keys: readonly string[]): VisSpec {
  if (spec.kind !== 'line' || hasLeft(spec, keys)) return spec;
  const plain = plainOf(styleOf(spec));
  // As the panel's where no line has a style of its own, so that it still counts as such a panel.
  if (!hasOwnStyles(spec)) return { ...spec, style: plain };
  const own = keys.map((key) => [key, { own: plain, ...spec.seriesStyle?.[key] }] as const);
  return { ...spec, seriesStyle: { ...spec.seriesStyle, ...Object.fromEntries(own) } };
}

/** What is said of one of several that became one: its unit, not what its single values show in place of a number. */
function formatOf(spec: VisSpec, key: string): FieldFormats[string] | undefined {
  const f = spec.kind === 'line' ? spec.fieldFormat?.[key] : undefined;
  return f && { unit: f.unit, decimals: f.decimals, noValue: null };
}

/** `spec` with each of `parts` drawn as the series it is of, in the colour of what is left out. */
function withParts(spec: VisSpec, parts: readonly Part[]): VisSpec {
  if (parts.length === 0) return spec;
  if (spec.kind === 'bars') {
    const given = parts.map((_, i) => [otherKey(i), OTHER_COLOUR] as const);
    return { ...spec, colours: { ...spec.colours, ...Object.fromEntries<number>(given) } };
  }
  if (spec.kind !== 'line') return spec;
  const seriesStyle: Record<string, SeriesStyle> = { ...spec.seriesStyle };
  const formats: Record<string, FieldFormats[string]> = { ...spec.fieldFormat };
  parts.forEach(({ like }, i) => {
    seriesStyle[otherKey(i)] = { ...seriesStyle[like], colour: OTHER_COLOUR };
    const format = formatOf(spec, like);
    if (format !== undefined) formats[otherKey(i)] = format;
  });
  return {
    ...spec,
    seriesStyle,
    ...(spec.fieldFormat === undefined ? {} : { fieldFormat: formats }),
  };
}

/** The ranges of a view: a query's lines on one axis, all upright or all mirrored, are one. */
interface Band {
  readonly keys: readonly string[];
  readonly axis: SeriesStyle['axis'];
  readonly words: readonly string[];
}

/** `v` with the range of each query's lines in place of them. */
function rangeView(v: FrameView, sources: FieldSources | undefined, n: number): FrameView {
  const { spec, result } = v;
  if (spec.kind !== 'line' || result.kind !== 'series') return v;
  const drawnKeys = result.series.map((s) => s.key);
  const at = standingsOf(spec, drawnKeys);
  const isSplit = new Set(drawnKeys.map((key) => seriesSide(spec, key))).size > 1;
  const bands = new Map<string, Band & { keys: string[] }>();
  for (const key of drawnKeys) {
    const axis = spec.seriesStyle?.[key]?.axis;
    const words = [
      refIn(sources, key),
      tp(`range.axis.${axis ?? 'left'}`),
      at.get(key)?.isMirrored === true ? tp('shown.mirrored') : '',
    ];
    const id = words.join('\u0000');
    const band = bands.get(id);
    if (band === undefined) bands.set(id, { keys: [key], axis, words });
    else band.keys.push(key);
  }
  const all = [...bands.values()];
  const told = toldApart(all.map((b) => b.words));
  const of: Change['of'] = (series) => {
    const byKey = new Map(series.map((s) => [s.key, s]));
    return all.flatMap((b, i) =>
      rangeOf(
        b.keys.flatMap((k) => byKey.get(k) ?? []),
        i,
        told[i],
      ),
    );
  };
  const styles: Record<string, SeriesStyle> = {};
  const formats: Record<string, FieldFormats[string]> = {};
  all.forEach((b, i) => {
    const keys = SIDES.map((side) => sideKey(side, i));
    const given = { colour: i % OTHER_COLOUR, ...(b.axis === undefined ? {} : { axis: b.axis }) };
    const one = b.keys[0] ?? '';
    Object.assign(styles, rangeStyles(styleFor(spec, one, isSplit), keys, given));
    const format = formatOf(spec, one);
    if (format !== undefined) for (const k of keys) formats[k] = format;
  });
  const words = tp('range.of', { n: new Intl.NumberFormat('en-GB').format(n) });
  const next: VisSpec = {
    ...spec,
    colourBy: { d2: 'series', d3: 'series', axis: 'left' },
    area: false,
    style: { ...styleOf(spec), fill: null, points: 'never' },
    seriesStyle: styles,
    ...(spec.fieldFormat === undefined ? {} : { fieldFormat: formats }),
    tooltip: {
      ...(spec.tooltip?.mode === 'hidden' ? { mode: 'hidden' } : { mode: 'all' }),
      sort: 'desc',
      of: words,
    },
  };
  const made = changedView(
    v,
    { id: `range ${all.map((b, i) => `${told[i] ?? ''} ${b.keys.join(' ')}`).join('|')}`, of },
    next,
  );
  const keys = all.map((_, i) => SIDES.map((side) => sideKey(side, i)));
  return made.data.kind !== 'series'
    ? made
    : {
        ...made,
        data: withSeries(made.data, { id: 'drawn', of: (series) => drawnOrder(series, keys) }),
      };
}
