/**
 * The highest series of a board's panel, cut out of what the browser has (VIZ-153, T07-044): nothing is asked for anew. The
 * view is planned over all of them first, so every line keeps its colour, its axis and its name whatever is left out. Where
 * they are stacked, those left out become one last part, and the total stays right. Each query has a top of its own.
 */
import type { SeriesFrame } from '../data/frames';
import type { VisSpec } from '../engine/api';
import { tp } from './t';
import { ranked } from '../vis/highest';
import type { PanelView } from './panelRun';
import { mostOf, type Shown } from './shown';
import type { FieldSources } from '../vis/fields';

type FrameView = Extract<PanelView, { kind: 'frame' }>;

/** What the menu says of a panel's series. */
export interface ShownOf {
  /** How many have a value in the range. */
  readonly n: number;
  /** How many of them are drawn. */
  readonly drawn: number;
  /** There are several queries, each with a top of its own. */
  readonly each: boolean;
}

/** The part that the series left out of a stack add up to. */
export const OTHER_KEY = 'ffffffffffffffff';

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

/** Of each query, the keys with a value, the highest first. */
const orders = new WeakMap<readonly SeriesFrame[], ReadonlyMap<string, readonly string[]>>();

function ordersOf(
  series: readonly SeriesFrame[],
  refOf: (key: string) => string,
): ReadonlyMap<string, readonly string[]> {
  let out = orders.get(series);
  if (out === undefined) {
    const refs = new Map<string, SeriesFrame[]>();
    for (const s of series) {
      const ref = refOf(s.key);
      const mine = refs.get(ref);
      if (mine === undefined) refs.set(ref, [s]);
      else mine.push(s);
    }
    out = new Map(
      [...refs].map(([ref, mine]) => [
        ref,
        ranked(mine, 'mean').flatMap((x) => (Number.isNaN(x.stat) ? [] : [x.s.key])),
      ]),
    );
    orders.set(series, out);
  }
  return out;
}

/** The sum of `series` at each time that any of them has; a gap where none has a value. */
export function sumOf(series: readonly SeriesFrame[], name: string): SeriesFrame {
  const sums = new Map<number, number>();
  for (const s of series)
    for (let i = 0; i < s.timestamps.length; i++) {
      const [at, v] = [s.timestamps[i] ?? 0, s.values[i] ?? NaN];
      const was = sums.get(at);
      if (was === undefined || Number.isNaN(was)) sums.set(at, v);
      else if (!Number.isNaN(v)) sums.set(at, was + v);
    }
  const timestamps = Float64Array.from(sums.keys()).sort();
  const values = timestamps.map((at) => sums.get(at) ?? NaN);
  return { key: OTHER_KEY, labels: {}, name, timestamps, values };
}

/** By the list that is cut, then by what is kept of it: a renderer is given the same list again. */
const cuts = new WeakMap<readonly SeriesFrame[], Map<string, readonly SeriesFrame[]>>();

function cutTo(
  series: readonly SeriesFrame[],
  keep: ReadonlySet<string>,
  id: string,
  withOther: boolean,
): readonly SeriesFrame[] {
  let by = cuts.get(series);
  if (by === undefined) {
    by = new Map();
    cuts.set(series, by);
  }
  let out = by.get(id);
  if (out === undefined) {
    const kept = series.filter((s) => keep.has(s.key));
    const left = withOther ? series.filter((s) => !keep.has(s.key)) : [];
    out = left.length === 0 ? kept : [...kept, sumOf(left, tp('shown.other', { n: left.length }))];
    by.set(id, out);
  }
  return out;
}

const views = new WeakMap<object, Map<string, object>>();

/** `x` with its series cut, the same one for the same. */
function withSeries<T extends { readonly series: readonly SeriesFrame[] }>(
  x: T,
  keep: ReadonlySet<string>,
  id: string,
  withOther: boolean,
): T {
  let by = views.get(x);
  if (by === undefined) {
    by = new Map();
    views.set(x, by);
  }
  let out = by.get(id) as T | undefined;
  if (out === undefined) {
    out = { ...x, series: cutTo(x.series, keep, id, withOther) };
    by.set(id, out);
  }
  return out;
}

/** What a panel shows of `v`, and what is said of it; `of` null: there is nothing to choose. */
export function shownView(
  v: PanelView,
  shown: Shown,
  sources?: FieldSources,
): { readonly view: PanelView; readonly of: ShownOf | null } {
  const series = seriesOf(v);
  if (series === null || v.kind !== 'frame') return { view: v, of: null };
  const refs = ordersOf(series, (key) => sources?.byKey?.get(key)?.ref ?? '');
  const n = [...refs.values()].reduce((sum, keys) => sum + keys.length, 0);
  const of = { n, drawn: n, each: refs.size > 1 };
  const most = mostOf(shown);
  if (n < 2) return { view: v, of: null };
  if (most === null || [...refs.values()].every((keys) => keys.length <= most))
    return { view: v, of };
  const kept = [...refs.values()].flatMap((keys) => keys.slice(0, most));
  return { view: cutView(v, kept), of: { ...of, drawn: kept.length } };
}

function cutView(v: FrameView, kept: readonly string[]): FrameView {
  const { data, result, held, spec } = v;
  if (data.kind !== 'series' || result.kind !== 'series') return v;
  const keep = new Set(kept);
  const other = isStacked(spec);
  const id = `${String(other)} ${[...kept].sort().join(' ')}`;
  return {
    ...v,
    data: withSeries(data, keep, id, other),
    result: withSeries(result, keep, id, other),
    ...(held?.kind === 'series' ? { held: withSeries(held, keep, id, other) } : {}),
  };
}
