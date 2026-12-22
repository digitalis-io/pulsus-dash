/**
 * `unit:table-view-perf`: a 2 000-row sort on the main thread, the most rows it may hold
 * (`MAIN_THREAD_ROWS`), within a frame. Timed in the `perf` project (#774); the split between the
 * main thread and the worker is in `viewPerf.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { manyHosts } from '../../dev/tableSynth';
import { steadyMs } from '../../test/steady';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './model';
import { NO_QUERY, tableView, type TableQuery } from './view';

const CTX = { unit: { kind: 'none' } as const, thresholds: null, legendFormat: null };
const SORT: TableQuery = {
  ...NO_QUERY,
  sort: [
    { field: 'job', dir: 'asc' },
    { field: 'Value', dir: 'desc' },
  ],
};

describe('unit:table-view-perf (budget)', () => {
  it('a 2 000-row sort on the main thread takes at most 16 ms', async () => {
    const m = tableModel(manyHosts(2000), null, DEFAULT_TABLE_OPTIONS, CTX);
    expect(tableView(m, SORT).shown).toBe(2000);
    const ms = await steadyMs(() => tableView(m, SORT), { budgetMs: 16, batch: 3, samples: 7 });
    expect(ms).toBeLessThanOrEqual(16);
  });
});
