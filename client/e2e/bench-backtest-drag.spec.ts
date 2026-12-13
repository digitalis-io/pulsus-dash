/**
 * `bench:backtest-drag` (#578 §5, #673 §5; ALR-011, ALR-095, PRF-002; T16 §4.5): the drawer's
 * backtest while its alert line is dragged, input to paint, on the harness `dev/backtest-drag`
 * (the backtest chart and its figures over `synthBacktest(578, 500, n, noise)` in
 * SharedArrayBuffers, simulated by the real shard pool). Chromium, the Vite dev server's modules.
 *
 * Workloads: clean 30 d (43 201 ticks, noise 0.01: a threshold is crossed cleanly about twice a
 * day), clean 7 d (10 081) and noisy 30 d (noise 1: every crossing chatters). Each drag is
 * `page.mouse`, one move a frame for 2 s, every move a new value. The harness's probe records,
 * per change, its input time, its rule key and the frame the handle drew it in, and per painted
 * result the frame and the key it painted as current.
 *
 * - Always (every host): no frame paints as current a key other than the handle's; at least 60
 *   changes; some threshold fires.
 * - `BACKTEST_BENCH_GATE=enforce` (the reference lab's machine (b), T05-006), clean workloads:
 *   every change's result painted current within one frame of its handle frame (p100), none
 *   coalesced, and the rAF gap's p99 ≤ 22.2 ms. Noisy: the lag and the coalesced count are
 *   report-only; the rAF gap is enforced.
 *
 * Results go to `test-results/bench/bench-backtest-drag.json`.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { DEV_SERVER, NEEDS_BFF, PREVIEW } from './bff.ts';

interface Probe {
  readonly changes: readonly { key: string; inputT: number; frame: number }[];
  readonly paints: readonly { key: string; frame: number; t: number; handleKey: string }[];
  readonly gaps: readonly number[];
  readonly fired: readonly number[];
}

const WORKLOADS = [
  { name: 'clean-30d', ticks: 43_201, noise: 0.01, clean: true },
  { name: 'clean-7d', ticks: 10_081, noise: 0.01, clean: true },
  { name: 'noisy-30d', ticks: 43_201, noise: 1, clean: false },
] as const;

const FRAME_MS = 1_000 / 60;
const enforce = process.env['BACKTEST_BENCH_GATE'] === 'enforce';

const quantile = (xs: readonly number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
};

test.describe('bench:backtest-drag', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  test('bench:backtest-drag', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'Chromium only');
    test.setTimeout(600_000);
    const results = [];
    for (const w of WORKLOADS) {
      await page.goto(
        `${DEV_SERVER}/t/demo/dev/backtest-drag?series=500&ticks=${String(w.ticks)}&noise=${String(w.noise)}`,
      );
      const h = page.locator('[data-backtest-harness]');
      await expect(h).toHaveAttribute('data-ready', 'true', { timeout: 120_000 });
      const handle = h.getByRole('slider', { name: 'Alert threshold' });
      // The handle shows after the shards' first decimation and run, queued behind their load:
      // 1–5 s after ready on a loaded host, so the default 5 s is too tight.
      await expect(handle).toBeVisible({ timeout: 30_000 });
      const box = await handle.boundingBox();
      const layer = await h.locator('[data-backtest-layer]').boundingBox();
      if (box === null || layer === null) throw new Error('no handle');
      const x = box.x + box.width / 2;
      let y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.evaluate(() => {
        (window as unknown as { backtestProbe: { start(): void } }).backtestProbe.start();
      });
      // One move a frame for 2 s, sweeping the middle of the plot so every move is a new value.
      let dir = -1;
      const top = layer.y + layer.height * 0.2;
      const bottom = layer.y + layer.height * 0.8;
      for (let k = 0; k < 120; k++) {
        y += dir * 4;
        if (y < top || y > bottom) {
          dir = -dir;
          y += 2 * dir * 4;
        }
        await page.mouse.move(x, y);
        await page.evaluate(
          () =>
            new Promise((r) =>
              requestAnimationFrame(() => {
                r(null);
              }),
            ),
        );
      }
      await page.mouse.up();
      await page.waitForTimeout(1_000);
      const probe = await page.evaluate(() =>
        (window as unknown as { backtestProbe: { stop(): Probe } }).backtestProbe.stop(),
      );
      const wrong = probe.paints.filter((p) => p.key !== p.handleKey);
      const lags: number[] = [];
      const lagMs: number[] = [];
      let coalesced = 0;
      // A sweep can come back to a value: a change is matched only to a paint of its key before the
      // next change to the same key (else it was coalesced).
      probe.changes.forEach((c, i) => {
        const again = probe.changes.slice(i + 1).find((x) => x.key === c.key);
        const p = probe.paints.find(
          (x) =>
            x.key === c.key && x.frame >= c.frame && (again === undefined || x.t < again.inputT),
        );
        if (p === undefined) {
          coalesced++;
          return;
        }
        lags.push(p.frame - c.frame);
        lagMs.push(p.t - c.inputT);
      });
      const r = {
        workload: w.name,
        series: 500,
        ticks: w.ticks,
        noise: w.noise,
        changes: probe.changes.length,
        coalesced,
        lagFramesP50: quantile(lags, 0.5),
        lagFramesMax: lags.length === 0 ? NaN : Math.max(...lags),
        lagMsP50: Number(quantile(lagMs, 0.5).toFixed(1)),
        lagMsMax: Number((lagMs.length === 0 ? NaN : Math.max(...lagMs)).toFixed(1)),
        rafGapP99Ms: Number(quantile(probe.gaps, 0.99).toFixed(1)),
        wrongKeyPaints: wrong.length,
        firedMax: Math.max(0, ...probe.fired),
      };
      results.push(r);
      expect(wrong, `${w.name}: a frame painted another key as current`).toEqual([]);
      expect(probe.changes.length, w.name).toBeGreaterThanOrEqual(60);
      expect(r.firedMax, w.name).toBeGreaterThan(0);
      if (enforce) {
        expect(r.rafGapP99Ms, `${w.name} rAF gap p99`).toBeLessThanOrEqual(22.2);
        if (w.clean) {
          expect(r.lagFramesMax, `${w.name} lag p100`).toBeLessThanOrEqual(1);
          expect(coalesced, `${w.name} coalesced`).toBe(0);
        }
      }
    }
    const out = {
      gate: 'bench:backtest-drag',
      enforced: enforce,
      frameMs: Number(FRAME_MS.toFixed(2)),
      workloads: results,
    };
    await mkdir('test-results/bench', { recursive: true });
    await writeFile(
      'test-results/bench/bench-backtest-drag.json',
      `${JSON.stringify(out, null, 2)}\n`,
    );
    console.log(JSON.stringify(out));
  });
});
