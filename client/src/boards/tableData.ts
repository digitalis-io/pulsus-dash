/**
 * A table panel's columns and rows from each query's run (T22 §4.7, #414): what its body draws and what
 * the panel editor's Columns and Overrides list, built once for both. The columns have their built-in
 * names here; `withFormats` gives them the names and formats of `vis.fields`.
 */
import type { DataPanelSpec } from '../api/types';
import type { ColumnSource } from '../vis/table/columns';
import { tableModel, type RefResult, type TableModel } from '../vis/table/model';
import { stepsInForce } from '../vis/thresholds';
import { modelOptions } from '../vis/table/tableState';
import { panelQueries, type QueryRef } from './panelQueries';
import type { PanelRun } from './usePanelRun';

export interface TableRef {
  readonly ref: QueryRef;
  readonly run: PanelRun;
}

export interface TableData {
  readonly model: TableModel;
  /**
   * The panel's queries, and whether each was rated (T22-017); one that hasn't answered was not. The same
   * array while nothing changes.
   */
  readonly sources: readonly ColumnSource[];
  readonly results: readonly RefResult[];
}

const NONE = { kind: 'none' } as const;
const empty: TableData = {
  model: tableModel([], null, modelOptions(undefined), {
    unit: NONE,
    thresholds: null,
    legendFormat: null,
  }),
  sources: [],
  results: [],
};

const resultIds = new WeakMap<object, number>();
let nextResultId = 1;

/** A stable id of a result object, so equal answers key equal models. */
function resultId(r: object): number {
  let id = resultIds.get(r);
  if (id === undefined) {
    id = nextResultId++;
    resultIds.set(r, id);
  }
  return id;
}

/** The latest tables of a first answer: a panel, and the editor's preview while a text is typed. */
const KEPT = 3;
const tables = new WeakMap<object, { readonly key: string; readonly data: TableData }[]>();

/** The table of `panel`'s answered queries: the same object while they and what shapes it are the same. */
export function tableData(panel: DataPanelSpec, refs: readonly TableRef[]): TableData {
  const legends = new Map(panelQueries(panel).map((q) => [q.ref, q.legendFormat ?? null]));
  const answered = refs.flatMap(({ ref, run }) =>
    run.outcome === null ? [] : [{ ref, outcome: run.outcome }],
  );
  const first = answered[0];
  if (first === undefined) return empty;
  const thresholds = stepsInForce(panel.vis);
  const legendFormat = panel.vis.legendFormat ?? null;
  const o = modelOptions(panel.vis.options);
  // Every input by value, the results by their identity.
  const key = JSON.stringify([
    refs.map((r) => r.ref),
    answered.map((r) => [
      r.ref,
      legends.get(r.ref) ?? null,
      resultId(r.outcome.result),
      r.outcome.planned.rateApplied,
    ]),
    o,
    thresholds,
    legendFormat,
  ]);
  const kept = tables.get(first.outcome.result) ?? [];
  const hit = kept.find((x) => x.key === key);
  if (hit !== undefined) return hit.data;
  const results = answered.map((r): RefResult => ({
    ref: r.ref,
    legendFormat: legends.get(r.ref) ?? null,
    result: r.outcome.result,
  }));
  const data: TableData = {
    model: tableModel(results, null, o, {
      unit: NONE,
      thresholds,
      legendFormat,
      // By the panel's queries, not by the answers so far: a column keeps its id, and its name.
      several: refs.length > 1,
    }),
    sources: refs.map((r) => ({
      ref: r.ref,
      rateApplied: r.run.outcome?.planned.rateApplied === true,
    })),
    results,
  };
  tables.set(first.outcome.result, [{ key, data }, ...kept].slice(0, KEPT));
  return data;
}
