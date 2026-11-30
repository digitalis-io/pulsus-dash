/**
 * Where a table view runs (T22 §4.7.2): up to `MAIN_THREAD_ROWS` rows on the main thread, above
 * in the panel's table worker (`table.worker.ts`), whose reply transfers `order`. A model is
 * copied to the worker once; later queries on it send only the query. A newer run of the panel,
 * an abort or `disposeTableView` rejects the pending run with an `AbortError`; the replies of an
 * older run are dropped. A worker that cannot start (no worker support, or the production CSP's
 * Trusted Types, which admit only the engine's worker scripts, ADR-0026, ADR-0033) leaves every
 * view of the page on the main thread. The GPU grid (#419) reads the same views.
 */
import { abortError } from '../transforms/slice';
import type { TableModel } from './model';
import type { TableReply, TableRequest } from './table.worker';
import { tableView, type TableQuery, type View, type ViewModel } from './view';

/** The most rows a view sorts and filters on the main thread (T22 §4.7.10: ≤ 16 ms). */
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

const DEFAULT_ENV: TableViewEnv = {
  createWorker: () =>
    new Worker(new URL('./table.worker.ts', import.meta.url), {
      type: 'module',
      name: 'dash-table',
    }) as unknown as TableWorkerLike,
};

/**
 * The worker could not start (no worker support, or the document's Trusted Types refuse its
 * script URL, ADR-0026): every later view of the page runs on the main thread, without another
 * attempt or another CSP report.
 */
let unavailable = false;

let env: TableViewEnv = DEFAULT_ENV;

/** Tests only: replaces parts of the environment; null restores the defaults. */
export function setTableViewEnv(e: Partial<TableViewEnv> | null): void {
  env = e === null ? DEFAULT_ENV : { ...DEFAULT_ENV, ...e };
  unavailable = false;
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
const modelIds = new WeakMap<TableModel, number>();
let nextModelId = 1;

function idOf(m: TableModel): number {
  let id = modelIds.get(m);
  if (id === undefined) {
    id = nextModelId++;
    modelIds.set(m, id);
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
    const view: View = {
      order: reply.order,
      total: reply.total,
      shown: reply.shown,
      groups: reply.groups,
      errors: reply.errors,
    };
    settle(slot, (p) => {
      p.resolve(view);
    });
  };
  w.onerror = () => {
    failed('The table worker failed');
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
 * The view of `m` under `q` for panel `panelId`: on the main thread up to `MAIN_THREAD_ROWS`
 * rows, else in the panel's worker. Not cancel-safe by dropping the promise: abort `signal`.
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
  if (m.n <= MAIN_THREAD_ROWS || unavailable) return Promise.resolve(tableView(m, q));
  const own = slot;
  let worker: TableWorkerLike;
  try {
    worker = workerOf(own);
  } catch {
    // No worker: the view runs here, over its main-thread budget (see `unavailable`).
    unavailable = true;
    return Promise.resolve(tableView(m, q));
  }
  const modelId = idOf(m);
  if (own.sent !== modelId) {
    worker.postMessage({ type: 'model', modelId, model: viewModel(m) }, []);
    own.sent = modelId;
  }
  return new Promise<View>((resolve, reject) => {
    const onAbort = (): void => {
      if (own.pending?.runId === runId) abortPending(own);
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
