import { afterEach, describe, expect, it } from 'vitest';
import { manyHosts } from '../../dev/tableSynth';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './model';
import { NO_QUERY, tableView, type TableQuery } from './view';
import { atOnce } from './viewCore';
import {
  MAIN_THREAD_ROWS,
  runTableView,
  setTableViewEnv,
  type TableWorkerLike,
} from './viewClient';
import {
  answering,
  onTableMessage,
  type TableReply,
  type TableRequest,
  type TableWorkerState,
} from './table.worker';

const CTX = { unit: { kind: 'none' } as const, thresholds: null, legendFormat: null };
const SORT: TableQuery = {
  ...NO_QUERY,
  sort: [
    { field: 'job', dir: 'asc' },
    { field: 'Value', dir: 'desc' },
  ],
};

/** A worker that runs the real protocol on this thread and records what crossed. */
function fakeWorker(log: {
  requests: TableRequest[];
  transfers: Transferable[][];
}): TableWorkerLike {
  const state: TableWorkerState = { models: new Map() };
  const w: TableWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(m) {
      log.requests.push(m);
      const reply = atOnce(onTableMessage(state, m));
      if (reply === null) return;
      queueMicrotask(() => {
        log.transfers.push('order' in reply ? [reply.order.buffer] : []);
        w.onmessage?.({ data: reply } as MessageEvent<TableReply>);
      });
    },
    terminate() {},
  };
  return w;
}

afterEach(() => {
  setTableViewEnv(null);
});

// The 2 000-row sort's time budget is in `view.perf.test.ts` (the `perf` project).
describe('unit:table-view-perf', () => {
  it(`up to ${String(MAIN_THREAD_ROWS)} rows stay on the main thread`, async () => {
    let created = 0;
    setTableViewEnv({
      createWorker: () => {
        created += 1;
        return fakeWorker({ requests: [], transfers: [] });
      },
    });
    const m = tableModel(manyHosts(2000), null, DEFAULT_TABLE_OPTIONS, CTX);
    const v = await runTableView('p1', m, SORT, new AbortController().signal);
    expect(v.shown).toBe(2000);
    expect(created).toBe(0);
  });

  it('a 10 000-row view goes through the worker, its order transferred', async () => {
    const log = { requests: [] as TableRequest[], transfers: [] as Transferable[][] };
    let created = 0;
    setTableViewEnv({
      createWorker: () => {
        created += 1;
        return fakeWorker(log);
      },
    });
    const m = tableModel(manyHosts(10_000), null, DEFAULT_TABLE_OPTIONS, CTX);
    const v = await runTableView('p2', m, SORT, new AbortController().signal);
    expect(created).toBe(1);
    expect(log.requests.map((r) => r.type)).toEqual(['model', 'view']);
    expect(log.transfers[0]?.length).toBe(1);
    expect(Array.from(v.order)).toEqual(Array.from(tableView(m, SORT).order));
    // A second query on the same model sends only the query.
    await runTableView('p2', m, NO_QUERY, new AbortController().signal);
    expect(log.requests.map((r) => r.type)).toEqual(['model', 'view', 'view']);
  });

  it('a newer run of the panel aborts the older one', async () => {
    setTableViewEnv({ createWorker: () => fakeWorker({ requests: [], transfers: [] }) });
    const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
    const first = runTableView('p3', m, SORT, new AbortController().signal);
    const second = runTableView('p3', m, NO_QUERY, new AbortController().signal);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect((await second).shown).toBe(5000);
  });

  // T03-026, ADR-0042 decision 7: no silent fallback above the main-thread limit.
  it('a worker that cannot start fails the run, and the next run tries again', async () => {
    let created = 0;
    setTableViewEnv({
      createWorker: () => {
        created += 1;
        throw new TypeError('This document requires a TrustedScriptURL');
      },
    });
    const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
    await expect(runTableView('p4', m, SORT, new AbortController().signal)).rejects.toThrow(
      'The table worker failed',
    );
    await expect(runTableView('p4', m, SORT, new AbortController().signal)).rejects.toThrow(
      'The table worker failed',
    );
    expect(created).toBe(2);
    // Within the main-thread limit the view still runs here.
    const small = tableModel(manyHosts(100), null, DEFAULT_TABLE_OPTIONS, CTX);
    expect((await runTableView('p4', small, SORT, new AbortController().signal)).shown).toBe(100);
  });

  it('a worker refused after it was made (a plain error event) fails the run', async () => {
    setTableViewEnv({
      createWorker: () => {
        const w: TableWorkerLike = {
          onmessage: null,
          onerror: null,
          postMessage() {
            queueMicrotask(() => {
              w.onerror?.(new Event('error'));
            });
          },
          terminate() {},
        };
        return w;
      },
    });
    const m = tableModel(manyHosts(5000), null, DEFAULT_TABLE_OPTIONS, CTX);
    await expect(runTableView('p5', m, SORT, new AbortController().signal)).rejects.toThrow(
      'The table worker failed',
    );
  });

  it('the worker looks for a newer question between rows, and leaves the old one', async () => {
    const m = tableModel(manyHosts(5_000), null, DEFAULT_TABLE_OPTIONS, CTX);
    const st: TableWorkerState = { models: new Map([[1, m]]) };
    const filters = [{ field: 'host', op: 'regex', pattern: '(?:\\w?){400}:' }] as const;
    const ask = (runId: number, q: TableQuery) =>
      onTableMessage(st, { type: 'view', runId, modelId: 1, q });
    const old = ask(1, { ...NO_QUERY, filters });
    expect(old.next().done).toBe(false);
    const next = atOnce(ask(2, NO_QUERY));
    expect(next !== null && 'shown' in next && next.shown).toBe(5_000);
    expect(old.next()).toEqual({ done: true, value: null });

    // Nor does it go on when nothing else is asked for.
    const left = ask(3, { ...NO_QUERY, filters });
    expect(left.next().done).toBe(false);
    atOnce(onTableMessage(st, { type: 'stop' }));
    expect(left.next()).toEqual({ done: true, value: null });

    // So does the script itself: both questions come before it is done with the first.
    const posted: TableReply[] = [];
    const answer = answering(st, (r) => posted.push(r));
    const both = [
      answer({ type: 'view', runId: 4, modelId: 1, q: { ...NO_QUERY, filters } }),
      answer({ type: 'view', runId: 5, modelId: 1, q: NO_QUERY }),
    ];
    await Promise.all(both);
    expect(posted.map((r) => r.runId)).toEqual([5]);
  });
});
