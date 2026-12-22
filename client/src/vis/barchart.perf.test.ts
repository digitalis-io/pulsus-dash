/**
 * `unit:grouped-plan` 2 000 series (plan #434 §5; T22 §4.9.4): `barchartModel` with groups and its
 * fit within 16 ms on the main thread. A `*.perf.test.ts` file runs in the `perf` project, after
 * every other test file (`vitest.config.ts`), so no other file competes for the cores it times.
 */
import { describe, expect, it } from 'vitest';
import { instant, type InstantSpec } from '../test/categoryFixtures';
import { steadyMs } from '../test/steady';
import { barchartModel, fitBarchart } from './barchart';

const m6 = (t: string): number => 6 * Array.from(t).length;

describe('unit:grouped-plan (budget)', () => {
  it('2 000 series: model and fit within 16 ms (median of 5)', async () => {
    const specs: InstantSpec[] = [];
    for (let c = 0; c < 200; c++)
      for (let g = 0; g < 10; g++)
        specs.push({
          labels: { version: `v${String(c)}`, region: `r${String(g)}` },
          value: c * 10 + g,
        });
    const r = instant(specs);
    if (r.kind === 'string') throw new Error('not a series result');
    // The budget is the main thread's work in the steady state (`src/test/steady.ts`).
    const run = (): void => {
      const m = barchartModel(r, {
        title: 'G',
        unit: { kind: 'none' },
        options: { groupBy: 'region' },
        thresholds: null,
      });
      const f = fitBarchart(m, { width: 1200, height: 900 }, m6);
      expect(f.notice).toBe('groupedPending');
    };
    // The first runs compile.
    for (let i = 0; i < 3; i++) run();
    expect(await steadyMs(run, { budgetMs: 16, batch: 1, samples: 5 })).toBeLessThanOrEqual(16);
  });
});
