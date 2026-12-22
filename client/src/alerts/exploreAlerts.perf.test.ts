/**
 * The Explore hash budget (#647 §4.4): `exploreHashes` of a 4 KB query in at most 0.2 ms of the main
 * thread's CPU time, in the steady state (`src/test/steady.ts`). A `*.perf.test.ts`: the `perf`
 * project runs it after the other files, so none competes for the core it times.
 */
import { describe, expect, it } from 'vitest';
import { steadyMs } from '../test/steady';
import { exploreHashes } from './exploreAlerts';

const BUDGET_MS = 0.2;

describe('exploreHashes budget', () => {
  it('a 4 KB query in at most 0.2 ms', async () => {
    const text = `sum(rate(x{a="${'y'.repeat(4096 - 20)}"}[5m]))`;
    expect(exploreHashes('promql', text)).toHaveLength(4);
    const ms = await steadyMs(() => exploreHashes('promql', text), {
      budgetMs: BUDGET_MS,
      batch: 100,
    });
    console.info(`exploreHashes 4 KB: ${ms.toFixed(3)} ms (budget ${String(BUDGET_MS)} ms)`);
    expect(ms).toBeLessThanOrEqual(BUDGET_MS);
  });
});
