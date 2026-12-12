/**
 * `bench:backtest-drag` (#578 §5; ALR-011, ALR-095; T16 §4.5): the backtest's work per threshold
 * change while a threshold is dragged. In Chromium, on the Vite dev server's modules, two
 * workloads of 500 series of 30 days at 1 m (`synthBacktest(578, 500, 43 201, noise)`), each
 * prepared once, then 60 thresholds each simulated and given their figures:
 *
 * - `clean` (noise 0.01): a threshold is crossed cleanly about twice a day. Its p95 of
 *   `simulate + figures` is the gate's: < 16 ms on the reference lab's machine (b), report-only on
 *   shared hosts (T05-006).
 * - `noisy` (noise 1, ±0.5): the series chatter at every crossing, so every crossing is many
 *   edges. Report-only: it records how the cost grows with frequent crossings.
 *
 * Both are written to `test-results/bench/bench-backtest-drag.json` (prepare time, p50, p95, max,
 * the fired range). Only the sanity checks fail the run: 60 samples per workload, and some
 * threshold fires.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { DEV_SERVER, NEEDS_BFF, PREVIEW } from './bff.ts';

interface DragResult {
  readonly prepareMs: number;
  readonly samples: readonly number[];
  readonly fired: readonly number[];
}

const WORKLOADS = [
  { name: 'clean', noise: 0.01, gate: true },
  { name: 'noisy', noise: 1, gate: false },
] as const;

test.describe('bench:backtest-drag', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  test('bench:backtest-drag', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'Chromium only');
    test.setTimeout(300_000);
    await page.goto(DEV_SERVER);
    const results = [];
    for (const w of WORKLOADS) {
      const r = await page.evaluate(async (noise: number): Promise<DragResult> => {
        // Vite serves the source modules; the paths are the dev server's.
        const synth = '/src/test/backtestSynth.ts';
        const sim = '/src/alerts/core/simulate.ts';
        const fig = '/src/alerts/core/figures.ts';
        const { synthBacktest, coreRule } = (await import(
          /* @vite-ignore */ synth
        )) as typeof import('../src/test/backtestSynth.ts');
        const { prepare, simulate } = (await import(
          /* @vite-ignore */ sim
        )) as typeof import('../src/alerts/core/simulate.ts');
        const { figures } = (await import(
          /* @vite-ignore */ fig
        )) as typeof import('../src/alerts/core/figures.ts');
        const d = synthBacktest(578, 500, 43_201, noise);
        const t0 = performance.now();
        const p = prepare(d);
        const prepareMs = performance.now() - t0;
        const ctx = {
          history: { available: false } as const,
          routing: {
            groups: [{ key: 'rule', waitMs: 30_000, intervalMs: 300_000, repeatMs: 14_400_000 }],
            seriesGroups: [...d.series.map(() => [0]), [0]],
          },
          ruleLabels: {},
          notify: true,
        };
        const samples: number[] = [];
        const fired: number[] = [];
        for (let k = 0; k < 60; k++) {
          const rule = coreRule({
            forMs: 300_000,
            cond: {
              type: 'threshold',
              op: 'above',
              value: 20 + k,
              low: 0,
              high: 0,
              by: 0,
              percent: false,
              overMs: 0,
            },
          });
          const t = performance.now();
          const f = figures(simulate(p, rule), d, ctx);
          samples.push(performance.now() - t);
          fired.push(f.fired);
        }
        return { prepareMs, samples, fired };
      }, w.noise);
      const sorted = [...r.samples].sort((a, b) => a - b);
      const q = (p: number): number =>
        sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? NaN;
      results.push({
        workload: w.name,
        noise: w.noise,
        gated: w.gate,
        series: 500,
        ticks: 43_201,
        thresholds: r.samples.length,
        prepareMs: Math.round(r.prepareMs),
        p50Ms: Number(q(0.5).toFixed(2)),
        p95Ms: Number(q(0.95).toFixed(2)),
        maxMs: Number((sorted.at(-1) ?? NaN).toFixed(2)),
        firedMin: Math.min(...r.fired),
        firedMax: Math.max(...r.fired),
      });
      expect(r.samples, w.name).toHaveLength(60);
      expect(Math.max(...r.fired), w.name).toBeGreaterThan(0);
    }
    const result = { gate: 'bench:backtest-drag', targetP95Ms: 16, workloads: results };
    await mkdir('test-results/bench', { recursive: true });
    await writeFile(
      'test-results/bench/bench-backtest-drag.json',
      `${JSON.stringify(result, null, 2)}\n`,
    );
    console.log(JSON.stringify(result));
  });
});
