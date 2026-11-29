/** A table panel's interaction state (#414): a stub until the implementation. */
import type { VisOptions } from '../../api/types';
import type { TableField } from './model';
import type { ColumnFilter, SortKey } from './view';

export interface ColumnState {
  readonly field: string;
  readonly width: number | null;
  readonly hidden: boolean;
  readonly present: boolean;
}
export interface TableState {
  readonly sort: readonly SortKey[];
  readonly filters: readonly ColumnFilter[];
  readonly columns: readonly ColumnState[];
  readonly frozen: number;
  readonly issuesOnly: boolean;
}
const EMPTY: TableState = { sort: [], filters: [], columns: [], frozen: -1, issuesOnly: true };
export function tableState(o: VisOptions | undefined, fields: readonly TableField[]): TableState {
  void o;
  void fields;
  return EMPTY;
}
export function visibleColumns(s: TableState): ColumnState[] {
  void s;
  return [];
}
export function writeOptions(o: VisOptions | undefined, s: TableState): VisOptions | undefined {
  void s;
  return o;
}
export function cycleSort(sort: readonly SortKey[], field: string, add: boolean): SortKey[] {
  void field;
  void add;
  return [...sort];
}
export function moveColumn(s: TableState, field: string, by: -1 | 1): TableState {
  void field;
  void by;
  return s;
}
export function setWidth(s: TableState, field: string, w: number): TableState {
  void field;
  void w;
  return s;
}
export function setHidden(s: TableState, field: string, hidden: boolean): TableState {
  void field;
  void hidden;
  return s;
}
export function setFilter(s: TableState, field: string, f: ColumnFilter | null): TableState {
  void field;
  void f;
  return s;
}
