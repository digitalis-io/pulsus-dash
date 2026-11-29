/** The table view client (T22 §4.7.2): stub until #413's implementation. */
import type { TableModel } from './model';
import type { TableReply, TableRequest } from './table.worker';
import type { TableQuery, View } from './view';

export const MAIN_THREAD_ROWS = 2000;
export interface TableWorkerLike {
  postMessage(m: TableRequest, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<TableReply>) => void) | null;
  onerror: ((e: Event) => void) | null;
  terminate(): void;
}
export interface TableViewEnv {
  createWorker(): TableWorkerLike;
}
export function setTableViewEnv(e: Partial<TableViewEnv> | null): void {
  void e;
}
export function runTableView(
  panelId: string,
  m: TableModel,
  q: TableQuery,
  signal: AbortSignal,
): Promise<View> {
  void panelId;
  void m;
  void q;
  void signal;
  return Promise.reject(new Error('not implemented'));
}
