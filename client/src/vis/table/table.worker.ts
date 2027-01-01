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
  tableViewWork,
  type TableQuery,
  type ViewCore,
  type ViewModel,
  type Work,
} from './viewCore';

export type TableRequest =
  | { readonly type: 'model'; readonly modelId: number; readonly model: ViewModel }
  | {
      readonly type: 'view';
      readonly runId: number;
      readonly modelId: number;
      readonly q: TableQuery;
    }
  | { readonly type: 'drop'; readonly modelId: number }
  /** Nobody waits for the run that is under way. */
  | { readonly type: 'stop' };

export type TableReply =
  ({ readonly runId: number } & ViewCore) | { readonly runId: number; readonly error: string };

export interface TableWorkerState {
  readonly models: Map<number, ViewModel>;
  /** The run that was asked for last: nobody waits for the ones before. Null: for none. */
  wanted?: number | null;
}

/** The most models a worker keeps: the newest one and the one before it. */
const KEEP = 2;

/** Applies one request; a `view` replies with the view, or `{error}`, or with nothing once another is asked for. */
export function* onTableMessage(st: TableWorkerState, m: TableRequest): Work<TableReply | null> {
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
    case 'stop':
      st.wanted = null;
      return null;
    case 'view': {
      st.wanted = m.runId;
      const model = st.models.get(m.modelId);
      if (model === undefined) return { runId: m.runId, error: 'The table worker has no model' };
      try {
        const work = tableViewWork(model, m.q, () => ({ left: MAX_REGEX_STEPS_WORKER }));
        for (;;) {
          const turn = work.next();
          if (turn.done === true) return { runId: m.runId, ...turn.value };
          yield;
          if (st.wanted !== m.runId) return null;
        }
      } catch (err) {
        return { runId: m.runId, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
}

/** Lets the messages in that have come meanwhile; a timer would wait 4 ms each time. */
function othersFirst(): Promise<void> {
  return new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      done();
    };
    port2.postMessage(null);
  });
}

/** What the script does with each message. */
export const answering =
  (st: TableWorkerState, post: (reply: TableReply) => void) =>
  async (m: TableRequest): Promise<void> => {
    const work = onTableMessage(st, m);
    for (;;) {
      const turn = work.next();
      if (turn.done === true) {
        if (turn.value !== null) post(turn.value);
        return;
      }
      await othersFirst();
    }
  };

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
  const answer = answering({ models: new Map() }, (reply) => {
    scope.postMessage(reply, 'order' in reply ? [reply.order.buffer] : []);
  });
  scope.onmessage = (e) => void answer(e.data);
}
