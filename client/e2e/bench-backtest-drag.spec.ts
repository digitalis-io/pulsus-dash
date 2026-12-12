/**
 * `bench:backtest-drag` (#578 §5; ALR-011, ALR-095; T16 §4.5): the backtest's work per threshold
 * change while a threshold is dragged. In Chromium, on the Vite dev server's modules:
 * `synthBacktest(578, 500, 43 201)` (500 series of 30 days at 1 m) is prepared once, then 60
 * thresholds are each simulated and given their figures. It reports the prepare time and the
 * p50, p95 and max of `simulate + figures` to `test-results/bench/bench-backtest-drag.json`;
 * the target is p95 < 16 ms on the reference lab's machine (b), report-only on shared hosts
 * (T05-006). Only the sanity checks fail the run: 60 samples, and the thresholds inside the data's
 * range fire.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { DEV_SERVER, NEEDS_BFF, PREVIEW } from './bff.ts';

interface DragResult {
  readonly prepareMs: number;
  readonly samples: readonly number[];
  readonly fired: readonly number[];
}

test.describe('bench:backtest-drag', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  test('bench:backtest-drag', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'Chromium only');
    test.setTimeout(180_000);
    await page.goto(DEV_SERVER);
    const r = await page.evaluate(async (): Promise<DragResult> => {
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
      const d = synthBacktest(578, 500, 43_201);
      const t0 = performance.now();
      const p = prepare(d);
      const prepareMs = performance.now() - t0;
      const ctx = {
        history: { available: false } as const,
        groups: [{ key: 'rule', waitMs: 30_000, intervalMs: 300_000, repeatMs: 14_400_000 }],
        seriesGroups: [...d.series.map(() => [0]), [0]],
        notify: true,
      };
      const samples: number[] = [];
      const fired: number[] = [];
      for (let k = 0; k < 60; k++) {
        const value = 20 + k;
        const rule = coreRule({
          forMs: 300_000,
          cond: {
            type: 'threshold',
            op: 'above',
            value,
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
    });
    const sorted = [...r.samples].sort((a, b) => a - b);
    const q = (p: number): number =>
      sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? NaN;
    const result = {
      gate: 'bench:backtest-drag',
      series: 500,
      ticks: 43_201,
      thresholds: r.samples.length,
      prepareMs: Math.round(r.prepareMs),
      p50Ms: Number(q(0.5).toFixed(2)),
      p95Ms: Number(q(0.95).toFixed(2)),
      maxMs: Number((sorted.at(-1) ?? NaN).toFixed(2)),
      targetP95Ms: 16,
      firedMin: Math.min(...r.fired),
      firedMax: Math.max(...r.fired),
    };
    await mkdir('test-results/bench', { recursive: true });
    await writeFile(
      'test-results/bench/bench-backtest-drag.json',
      `${JSON.stringify(result, null, 2)}\n`,
    );
    console.log(JSON.stringify(result));
    expect(r.samples).toHaveLength(60);
    expect(result.firedMax).toBeGreaterThan(0);
  });
});
