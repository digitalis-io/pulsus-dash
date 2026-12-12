import { afterEach, describe, expect, it } from 'vitest';
import { manyHosts } from '../../dev/tableSynth';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './model';
import { NO_QUERY, tableView, type TableQuery } from './view';
import {
  MAIN_THREAD_ROWS,
  runTableView,
  setTableViewEnv,
  type TableWorkerLike,
} from './viewClient';
import {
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
      const reply = onTableMessage(state, m);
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

describe('unit:table-view-perf', () => {
  it('a 2 000-row sort on the main thread takes at most 16 ms', () => {
    const m = tableModel(manyHosts(2000), null, DEFAULT_TABLE_OPTIONS, CTX);
    expect(tableView(m, SORT).shown).toBe(2000);
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      tableView(m, SORT);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[3]).toBeLessThanOrEqual(16);
  });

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
});
