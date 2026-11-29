/** The table model (T22 §4.7.2, T22-024): stub until #413's implementation. */
import type { QueryRef } from '../../boards/panelQueries';
import type { Coverage, Reducer, SeriesFrame, State } from '../../data/frames';
import type { Unit } from '../../i18n/format';
import type { ExploreResult } from '../autovis';
import type { Thresholds } from '../thresholds';

export type FieldType = 'string' | 'number' | 'time' | 'json';
export interface TableField {
  readonly id: string;
  readonly header: string;
  readonly type: FieldType;
  readonly unit: Unit | null;
  readonly ref: QueryRef | null;
  readonly reducer: Reducer | null;
}
export interface TableModel {
  readonly fields: readonly TableField[];
  readonly n: number;
  readonly keys: readonly string[];
  readonly members: readonly (readonly string[] | null)[];
  readonly num: ReadonlyMap<string, Float64Array>;
  readonly str: ReadonlyMap<string, Uint32Array>;
  readonly dict: readonly string[];
  readonly states: ReadonlyMap<string, Uint8Array>;
  readonly spark: ReadonlyMap<string, SeriesFrame> | null;
  readonly coverage: Coverage;
}
export interface TableOptions {
  readonly rows: 'series' | 'time';
  readonly reducers: readonly Reducer[];
  readonly labels: 'columns' | 'name';
  readonly joinBy: readonly string[];
}
export interface RefResult {
  readonly ref: QueryRef;
  readonly legendFormat: string | null;
  readonly result: ExploreResult;
}
export interface TableContext {
  readonly unit: Unit;
  readonly thresholds: Thresholds | null;
  readonly legendFormat: string | null;
}
export const DEFAULT_TABLE_OPTIONS: TableOptions = {
  rows: 'series',
  reducers: ['last'],
  labels: 'columns',
  joinBy: [],
};
export const STATE_NONE = 255;
export function stateCode(s: State): number {
  void s;
  return -1;
}
export function tableModel(
  results: readonly RefResult[],
  base: ExploreResult | null,
  o: TableOptions,
  ctx: TableContext,
): TableModel {
  void results;
  void base;
  void o;
  void ctx;
  return {
    fields: [{ id: 'x', header: 'x', type: 'string', unit: null, ref: null, reducer: null }],
    n: -1,
    keys: [],
    members: [],
    num: new Map(),
    str: new Map(),
    dict: [],
    states: new Map(),
    spark: null,
    coverage: {} as Coverage,
  };
}
export function cellNumber(m: TableModel, field: string, row: number): number {
  void m;
  void field;
  void row;
  return -1;
}
export function cellText(m: TableModel, field: string, row: number): string {
  void m;
  void field;
  void row;
  return '?';
}
