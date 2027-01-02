/**
 * The highest series of a board's panel, cut out of what the browser has (VIZ-153, T07-044): nothing is asked for anew. The
 * view is planned over all of them first, so every line keeps its colour, its axis and its name whatever is left out. Where
 * they are stacked, those left out become one last part, and the total stays right. Each query has a top of its own.
 */
import type { DataPanelSpec } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { FieldFormats, SeriesStyle, VisSpec } from '../engine/api';
import { OTHER_COLOUR } from '../engine/canvas2d/seriesColour';
import type { FieldSources } from '../vis/fields';
import { ranked } from '../vis/highest';
import {
  drawnOrder,
  OTHER_KEY,
  otherOf,
  rangeOf,
  rangeStyles,
  sideKey,
  SIDES,
} from '../vis/madeUp';
import { styleOf } from '../vis/style';
import type { PanelView } from './panelRun';
import { shownMarks } from './panelMarks';
import { choicesOf, mostOf, type Shown, type ShownOf } from './shown';
import { tp } from './t';

type FrameView = Extract<PanelView, { kind: 'frame' }>;

/** The series of `v` that can be cut; null: its kind isn't one of these. */
function seriesOf(v: PanelView): readonly SeriesFrame[] | null {
  if (v.kind !== 'frame' || v.volume === true || v.result.kind !== 'series') return null;
  return (v.vis === 'line' || v.vis === 'bars') && v.data.kind === 'series'
    ? v.result.series
    : null;
}

/** Whether the values stand on each other. */
const isStacked = (spec: VisSpec): boolean =>
  spec.kind === 'bars' || (spec.kind === 'line' && spec.style?.stack != null);

const refIn = (sources: FieldSources | undefined, key: string): string =>
  sources?.byKey?.get(key)?.ref ?? '';

type Orders = ReadonlyMap<string, readonly string[]>;
/** By the list, with the queries that it was of. */
const orders = new WeakMap<
  readonly SeriesFrame[],
  { readonly sources: FieldSources | undefined; readonly of: Orders }
>();

/** Of each query, the keys with a value, the highest first. */
function ordersOf(series: readonly SeriesFrame[], sources: FieldSources | undefined): Orders {
  const held = orders.get(series);
  if (held !== undefined && held.sources === sources) return held.of;
  const refs = new Map<string, SeriesFrame[]>();
  for (const s of series) {
    const ref = refIn(sources, s.key);
    const mine = refs.get(ref);
    if (mine === undefined) refs.set(ref, [s]);
    else mine.push(s);
  }
  const of = new Map(
    [...refs].map(([ref, mine]) => [
      ref,
      ranked(mine, 'mean').flatMap((x) => (Number.isNaN(x.stat) ? [] : [x.s.key])),
    ]),
  );
  orders.set(series, { sources, of });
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
  shown: Shown,
  vis: DataPanelSpec['vis'],
  sources?: FieldSources,
): { readonly view: PanelView; readonly of: ShownOf | null } {
  const marks = shownMarks(v, shown, vis);
  if (marks !== null) return marks;
  const series = seriesOf(v);
  if (series === null || v.kind !== 'frame') return { view: v, of: null };
  const refs = ordersOf(series, sources);
  const n = [...refs.values()].reduce((sum, keys) => sum + keys.length, 0);
  if (n < 2) return { view: v, of: null };
  const choices = choicesOf(v.vis).filter((x) => x !== 'range' || !isStacked(v.spec));
  const of = { n, drawn: n, each: refs.size > 1, by: 'mean' as const, choices };
  if (shown === 'range' && choices.includes(shown)) return { view: rangeView(v, sources, n), of };
  const most = mostOf(shown);
  if (most === null || [...refs.values()].every((keys) => keys.length <= most))
    return { view: v, of };
  const kept = [...refs.values()].flatMap((keys) => keys.slice(0, most));
  return { view: topView(v, kept), of: { ...of, drawn: kept.length } };
}

/** `v` with the series `kept` alone, and what the others add up to where they stand on each other. */
function topView(v: FrameView, kept: readonly string[]): FrameView {
  const keep = new Set(kept);
  const other = isStacked(v.spec);
  const of: Change['of'] = (series) => {
    const mine = series.filter((s) => keep.has(s.key));
    return other && mine.length < series.length
      ? [...mine, otherOf(series.filter((s) => !keep.has(s.key)))]
      : mine;
  };
  const id = `${String(other)} ${[...kept].sort().join(' ')}`;
  const spec = !other
    ? v.spec
    : v.spec.kind === 'bars'
      ? { ...v.spec, colours: { ...v.spec.colours, [OTHER_KEY]: OTHER_COLOUR } }
      : v.spec.kind === 'line'
        ? {
            ...v.spec,
            seriesStyle: { ...v.spec.seriesStyle, [OTHER_KEY]: { colour: OTHER_COLOUR } },
          }
        : v.spec;
  return changedView(v, { id, of }, spec);
}

/** The ranges of a view: a query's lines on one axis are one, since those of two aren't in one unit. */
interface Band {
  readonly of: string;
  readonly keys: readonly string[];
  readonly axis: SeriesStyle['axis'];
}

/** `v` with the range of each query's lines in place of them. */
function rangeView(v: FrameView, sources: FieldSources | undefined, n: number): FrameView {
  const { spec, result } = v;
  if (spec.kind !== 'line' || result.kind !== 'series') return v;
  const bands = new Map<string, Band & { keys: string[] }>();
  for (const { key } of result.series) {
    const axis = spec.seriesStyle?.[key]?.axis;
    const ref = refIn(sources, key);
    const id = `${ref} ${axis ?? ''}`;
    const band = bands.get(id);
    if (band === undefined) bands.set(id, { of: ref, keys: [key], axis });
    else band.keys.push(key);
  }
  const all = [...bands.values()];
  const refs = new Set(all.map((b) => b.of));
  const nameOf = (b: Band): string => {
    const side = refs.size < all.length ? tp(`range.axis.${b.axis ?? 'left'}`) : '';
    return [refs.size > 1 ? b.of : '', side].filter((x) => x !== '').join(', ');
  };
  const of: Change['of'] = (series) => {
    const byKey = new Map(series.map((s) => [s.key, s]));
    return all.flatMap((b, i) =>
      rangeOf(
        b.keys.flatMap((k) => byKey.get(k) ?? []),
        i,
        nameOf(b),
      ),
    );
  };
  const styles: Record<string, SeriesStyle> = {};
  const formats: Record<string, FieldFormats[string]> = {};
  all.forEach((b, i) => {
    const keys = SIDES.map((side) => sideKey(side, i));
    const given = { colour: i % OTHER_COLOUR, ...(b.axis === undefined ? {} : { axis: b.axis }) };
    Object.assign(styles, rangeStyles(spec, keys, given));
    // Lines of one axis are in one unit; what a single one of them has of its own isn't said of all.
    const format = spec.fieldFormat?.[b.keys[0] ?? ''];
    if (format !== undefined)
      for (const k of keys)
        formats[k] = { unit: format.unit, decimals: format.decimals, noValue: null };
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
    { id: `range ${all.map((b) => b.keys.join(' ')).join('|')}`, of },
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
