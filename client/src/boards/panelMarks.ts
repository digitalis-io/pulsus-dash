/**
 * The highest of a board's panel that shows one value of each series (VIZ-153, T07-044): its bars, gauges, or the rows of its table, by
 * the value that it shows. Each keeps its colour and its place among the others.
 */
import type { CategoryRow, Reducer } from '../data/frames';
import { OTHER_COLOUR } from '../engine/canvas2d/seriesColour';
import type { BarchartModel } from '../vis/barchart';
import type { BargaugeModel } from '../vis/bargauge';
import { ranked } from '../vis/highest';
import { reduceSeries } from '../vis/reduce';
import { OTHER_KEY, otherName } from '../vis/madeUp';
import { modelOptions } from '../vis/table/tableState';
import type { DataPanelSpec } from '../api/types';
import type { PanelView } from './panelRun';
import { reducerRank, type RankStat } from './rank';
import { mostOf, resolveShown, type Shown, type ShownOf } from './shown';
import type { TableRef } from './tableData';

/** What a reducer's highest are the highest by: a sum or a count is no statistic of the ranks. */
const byOf = (r: Reducer | undefined): RankStat | 'value' =>
  r === undefined || r === 'last' || r === 'mean' || r === 'max' ? reducerRank(r) : 'value';

type Marks = BarchartModel | BargaugeModel;
const cut = new WeakMap<Marks, Map<string, Marks>>();

/** What the rows that are left out of a whole add up to. */
const otherRow = (left: readonly CategoryRow[]): CategoryRow => ({
  key: OTHER_KEY,
  labels: {},
  name: otherName(left.length),
  value: left.reduce((sum, m) => sum + m.value, 0),
  state: null,
  baseline: null,
  anomaly: null,
  colourIndex: OTHER_COLOUR,
  members: left.map(({ key, labels, name, value }) => ({ key, labels, name, value })),
});

/** `m` with its `most` highest rows; `isWhole`: they are parts of one, and what is left out is one more. */
function topOf<M extends Marks>(m: M, most: number, isWhole: boolean): M {
  let by = cut.get(m);
  if (by === undefined) {
    by = new Map();
    cut.set(m, by);
  }
  const id = `${String(most)} ${String(isWhole)}`;
  let out = by.get(id) as M | undefined;
  if (out === undefined) {
    const valued = m.all.filter((x) => !Number.isNaN(x.value));
    const kept = new Set(valued.toSorted((a, b) => b.value - a.value).slice(0, most));
    const all = m.all.filter((x) => kept.has(x));
    const left = valued.filter((x) => !kept.has(x));
    out = { ...m, all: isWhole && left.length > 0 ? [...all, otherRow(left)] : all };
    by.set(id, out);
  }
  return out;
}

/** What a panel of bars or gauges shows of `v`; null: `v` isn't one, or its bars stand in groups. */
export function shownMarks(
  v: PanelView,
  asked: Shown,
  vis: DataPanelSpec['vis'],
): { readonly view: PanelView; readonly of: ShownOf | null } | null {
  if (v.kind !== 'category' && v.kind !== 'bargauge') return null;
  if (v.kind === 'category' && v.model.groups !== null) return null;
  const n = v.model.all.filter((x) => !Number.isNaN(x.value)).length;
  if (n < 2) return null;
  const { choices, shown } = resolveShown(vis, asked);
  const by = byOf(vis.options?.reducer);
  const of = { shown, n, drawn: n, each: false, by, choices, room: Infinity };
  const most = mostOf(shown);
  if (most === null || n <= most) return { view: v, of };
  const view =
    v.kind === 'category'
      ? { ...v, model: topOf(v.model, most, vis.kind === 'pie') }
      : { ...v, model: topOf(v.model, most, false) };
  return { view, of: { ...of, drawn: most } };
}

const tables = new WeakMap<object, Map<string, object>>();

/**
 * What a table shows of its one query; null: it joins several, whose rows are of them all, or has a row for each time, or
 * has no answer with series.
 */
export function shownTable(
  refs: readonly TableRef[],
  asked: Shown,
  vis: DataPanelSpec['vis'],
): { readonly refs: readonly TableRef[]; readonly of: ShownOf | null } | null {
  const [one, ...more] = refs;
  const o = one?.run.outcome;
  const { rows, reducers } = modelOptions(vis.options);
  if (one === undefined || more.length > 0 || rows === 'time' || o == null) return null;
  const { result } = o;
  if (result.kind !== 'series') return null;
  // What its first column of values has of each.
  const first = result.source === 'instant' ? 'last' : (reducers[0] ?? 'last');
  const all = result.series.filter((s) => s.values.some(Number.isFinite));
  const n = all.length;
  if (n < 2) return null;
  const { choices, shown } = resolveShown(vis, asked);
  const of = { shown, n, drawn: n, each: false, by: byOf(first), choices, room: Infinity };
  const most = mostOf(shown);
  if (most === null || n <= most) return { refs, of };
  let made = tables.get(result);
  if (made === undefined) {
    made = new Map();
    tables.set(result, made);
  }
  const id = `${first} ${String(most)}`;
  let next = made.get(id) as typeof result | undefined;
  if (next === undefined) {
    const order = ranked(all, (s) => reduceSeries(s, first));
    const kept = new Set(order.slice(0, most).map((x) => x.s));
    next = { ...result, series: result.series.filter((s) => kept.has(s)) };
    made.set(id, next);
  }
  return {
    refs: [{ ...one, run: { ...one.run, outcome: { ...o, result: next } } }],
    of: { ...of, drawn: most },
  };
}
