/** The table worker (T22 §4.7.5): stub until #413's implementation. */
import type { TableQuery } from './view';

export type TableRequest =
  | { readonly type: 'model'; readonly modelId: number }
  | {
      readonly type: 'view';
      readonly runId: number;
      readonly modelId: number;
      readonly q: TableQuery;
    };
export type TableReply =
  | {
      readonly runId: number;
      readonly order: Uint32Array;
      readonly total: number;
      readonly shown: number;
    }
  | { readonly runId: number; readonly error: string };
export interface TableWorkerState {
  models: Map<number, unknown>;
}
export function onTableMessage(st: TableWorkerState, m: TableRequest): TableReply | null {
  void st;
  void m;
  return null;
}
