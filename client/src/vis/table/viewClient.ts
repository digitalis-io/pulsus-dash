/**
 * Where a table view runs (T22 §4.7.2): up to `MAIN_THREAD_ROWS` rows on the main thread, above, or
 * where a pattern is too much work for that one, in the worker of each mounted table (`table.worker.ts`), whose reply transfers `order`. A model is
 * copied to the worker once; later queries on it send only the query. A newer run of the panel,
 * an abort or `disposeTableView` rejects the pending run with an `AbortError`; the replies of an
 * older run are dropped. The worker starts through the application worker policy
 * (`spawnAppWorker('table')`, T03-026, ADR-0042). A worker that cannot start, or that fails,
 * rejects the run with "The table worker failed"; the next run tries a new worker. There is no
 * silent fallback to the main thread above `MAIN_THREAD_ROWS`. The GPU grid (#419) reads the same
 * views.
 */
import { spawnAppWorker } from '../../workers/policy';
import { abortError } from '../transforms/slice';
import type { TableModel } from './model';
import type { TableReply, TableRequest } from './table.worker';
import {
  MAIN_THREAD_ROWS,
  resolveView,
  tableViewHere,
  type TableQuery,
  type View,
  type ViewModel,
} from './view';

export { MAIN_THREAD_ROWS };

export interface TableWorkerLike {
  postMessage(m: TableRequest, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<TableReply>) => void) | null;
  onerror: ((e: Event) => void) | null;
  terminate(): void;
}

export interface TableViewEnv {
  createWorker(): TableWorkerLike;
}

const DEFAULT_ENV: TableViewEnv = {
  createWorker: () => spawnAppWorker('table') as unknown as TableWorkerLike,
};

/** The client's worker error: a worker that cannot start, or that fails (an `error` event). */
const WORKER_FAILED = 'The table worker failed';

let env: TableViewEnv = DEFAULT_ENV;

/** Tests only: replaces parts of the environment; null restores the defaults. */
export function setTableViewEnv(e: Partial<TableViewEnv> | null): void {
  env = e === null ? DEFAULT_ENV : { ...DEFAULT_ENV, ...e };
}

interface Pending {
  readonly runId: number;
  readonly resolve: (v: View) => void;
  readonly reject: (e: unknown) => void;
  readonly cleanup: () => void;
}

interface Slot {
  runId: number;
  worker: TableWorkerLike | null;
  /** The model the worker holds, by id. */
  sent: number | null;
  pending: Pending | null;
}

const slots = new Map<string, Slot>();
/**
 * By the rows and their states: new names or formats over the same rows (`withFormats`) are the same model here, and
 * states that a value mapping changes are another (T28-005).
 */
const modelIds = new WeakMap<TableModel['num'], WeakMap<TableModel['states'], number>>();
let nextModelId = 1;

function idOf(m: TableModel): number {
  let byStates = modelIds.get(m.num);
  if (byStates === undefined) {
    byStates = new WeakMap();
    modelIds.set(m.num, byStates);
  }
  let id = byStates.get(m.states);
  if (id === undefined) {
    id = nextModelId++;
    byStates.set(m.states, id);
  }
  return id;
}

function settle(slot: Slot, f: (p: Pending) => void): void {
  const p = slot.pending;
  if (p === null) return;
  slot.pending = null;
  p.cleanup();
  f(p);
}

function abortPending(slot: Slot): void {
  settle(slot, (p) => {
    p.reject(abortError());
  });
}

function dropWorker(slot: Slot): void {
  slot.worker?.terminate();
  slot.worker = null;
  slot.sent = null;
}

function workerOf(slot: Slot): TableWorkerLike {
  if (slot.worker !== null) return slot.worker;
  const w = env.createWorker();
  const failed = (message: string): void => {
    if (slot.worker !== w) return;
    settle(slot, (p) => {
      p.reject(new Error(message));
    });
    dropWorker(slot);
  };
  w.onmessage = (e) => {
    const reply = e.data;
    if (slot.worker !== w || slot.pending?.runId !== reply.runId) return;
    if ('error' in reply) {
      failed(reply.error);
      return;
    }
    const view: View = resolveView({
      order: reply.order,
      total: reply.total,
      shown: reply.shown,
      groups: reply.groups,
      issues: reply.issues,
    });
    settle(slot, (p) => {
      p.resolve(view);
    });
  };
  w.onerror = () => {
    failed(WORKER_FAILED);
  };
  slot.worker = w;
  return w;
}

/** The typed arrays and fields the worker needs (no series, no coverage). */
function viewModel(m: TableModel): ViewModel {
  return {
    fields: m.fields,
    n: m.n,
    keys: m.keys,
    num: m.num,
    str: m.str,
    dict: m.dict,
    states: m.states,
  };
}

/**
 * The view of `m` under `q` for the table `panelId`: on the main thread up to `MAIN_THREAD_ROWS`
 * rows, unless a filter is too much work there, else in the table's worker. Not cancel-safe by dropping the promise: abort `signal`.
 */
export function runTableView(
  panelId: string,
  m: TableModel,
  q: TableQuery,
  signal: AbortSignal,
): Promise<View> {
  let slot = slots.get(panelId);
  if (slot === undefined) {
    slot = { runId: 0, worker: null, sent: null, pending: null };
    slots.set(panelId, slot);
  }
  abortPending(slot);
  slot.runId += 1;
  const runId = slot.runId;
  if (signal.aborted) return Promise.reject(abortError());
  const here = tableViewHere(m, q);
  if (here !== null) return Promise.resolve(here);
  const own = slot;
  let worker: TableWorkerLike;
  try {
    worker = workerOf(own);
  } catch (cause: unknown) {
    // The worker cannot start (T03-026): the run fails; it never moves to the main thread.
    return Promise.reject(new Error(WORKER_FAILED, { cause }));
  }
  const modelId = idOf(m);
  if (own.sent !== modelId) {
    worker.postMessage({ type: 'model', modelId, model: viewModel(m) }, []);
    own.sent = modelId;
  }
  return new Promise<View>((resolve, reject) => {
    const onAbort = (): void => {
      if (own.pending?.runId !== runId) return;
      // Nothing else is asked for that would end its work.
      worker.postMessage({ type: 'stop' }, []);
      abortPending(own);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    own.pending = {
      runId,
      resolve,
      reject,
      cleanup: () => {
        signal.removeEventListener('abort', onAbort);
      },
    };
    worker.postMessage({ type: 'view', runId, modelId, q }, []);
  });
}

/** Rejects the panel's pending run, terminates its worker and forgets it. */
export function disposeTableView(panelId: string): void {
  const slot = slots.get(panelId);
  if (slot === undefined) return;
  abortPending(slot);
  dropWorker(slot);
  slots.delete(panelId);
}
