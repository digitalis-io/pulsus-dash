/** The table view (T22 §4.7.2): stub until #413's implementation. */
import type { State } from '../../data/frames';
import type { TableModel } from './model';

export type Cmp = '>' | '>=' | '<' | '<=' | '=' | '!=';
export type ColumnFilter = { readonly field: string } & (
  | { readonly op: 'contains'; readonly text: string }
  | { readonly op: 'regex'; readonly pattern: string }
  | { readonly op: 'cmp'; readonly cmp: Cmp; readonly value: number }
  | { readonly op: 'between'; readonly from: number; readonly to: number }
  | { readonly op: 'expr'; readonly expr: string }
);
export interface SortKey {
  readonly field: string;
  readonly dir: 'asc' | 'desc';
}
export interface TableQuery {
  readonly sort: readonly SortKey[];
  readonly filters: readonly ColumnFilter[];
  readonly issuesOnly: boolean;
  readonly groupBy: string | null;
}
export interface ViewGroup {
  readonly value: string;
  readonly from: number;
  readonly to: number;
  readonly worst: State | null;
}
export interface FilterError {
  readonly index: number;
  readonly message: string;
}
export interface View {
  readonly order: Uint32Array;
  readonly total: number;
  readonly shown: number;
  readonly groups: readonly ViewGroup[] | null;
  readonly errors: readonly FilterError[];
}
export const NO_QUERY: TableQuery = { sort: [], filters: [], issuesOnly: false, groupBy: null };
export function tableView(m: TableModel, q: TableQuery): View {
  void m;
  void q;
  return {
    order: new Uint32Array(0),
    total: -1,
    shown: -1,
    groups: [],
    errors: [{ index: -1, message: '' }],
  };
}
