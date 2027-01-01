/**
 * The table worker (T22 §4.7.2, §4.7.5): it holds the models of one panel's tables as their typed
 * arrays (a structured-clone copy; the main thread keeps its own for the cells) and runs
 * `tableViewCore` on them (no message catalogue in this bundle: the main thread resolves the
 * filter issues, ADR-0042), replying with the `order` buffer transferred. A model is sent once per
 * `modelId`; each query after it sends only the query. `onmessage` is bound only inside a
 * dedicated worker, so the tests drive `onTableMessage` directly.
 */
import {
  MAX_REGEX_STEPS_WORKER,
  tableViewCore,
  type TableQuery,
  type ViewCore,
  type ViewModel,
} from './viewCore';

export type TableRequest =
  | { readonly type: 'model'; readonly modelId: number; readonly model: ViewModel }
  | {
      readonly type: 'view';
      readonly runId: number;
      readonly modelId: number;
      readonly q: TableQuery;
    }
  | { readonly type: 'drop'; readonly modelId: number };

export type TableReply =
  ({ readonly runId: number } & ViewCore) | { readonly runId: number; readonly error: string };

export interface TableWorkerState {
  readonly models: Map<number, ViewModel>;
}

/** The most models a worker keeps: the newest one and the one before it. */
const KEEP = 2;

/** Applies one request; a `view` replies with the view, or `{error}`. */
export function onTableMessage(st: TableWorkerState, m: TableRequest): TableReply | null {
  switch (m.type) {
    case 'model':
      st.models.set(m.modelId, m.model);
      while (st.models.size > KEEP) {
        const oldest = st.models.keys().next().value;
        if (oldest === undefined) break;
        st.models.delete(oldest);
      }
      return null;
    case 'drop':
      st.models.delete(m.modelId);
      return null;
    case 'view': {
      const model = st.models.get(m.modelId);
      if (model === undefined) return { runId: m.runId, error: 'The table worker has no model' };
      try {
        return { runId: m.runId, ...tableViewCore(model, m.q, MAX_REGEX_STEPS_WORKER) };
      } catch (err) {
        return { runId: m.runId, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<TableRequest>) => void) | null;
  postMessage(m: TableReply, transfer: Transferable[]): void;
}

function inDedicatedWorker(): boolean {
  const scope = globalThis as { DedicatedWorkerGlobalScope?: abstract new () => unknown };
  const ctor = scope.DedicatedWorkerGlobalScope;
  return ctor !== undefined && globalThis instanceof ctor;
}

if (inDedicatedWorker()) {
  const scope = globalThis as unknown as WorkerScope;
  const state: TableWorkerState = { models: new Map() };
  scope.onmessage = (e) => {
    const reply = onTableMessage(state, e.data);
    if (reply === null) return;
    scope.postMessage(reply, 'order' in reply ? [reply.order.buffer] : []);
  };
}
export const answering = (st: TableWorkerState, post: (r: TableReply) => void) => (m: TableRequest) => { const r = onTableMessage(st, m); if (r !== null) post(r); return Promise.resolve(); };
