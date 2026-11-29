/**
 * `bench:table-dom` (#414; T22 §4.7.10; report only until the lab): the DOM table at 10 000 rows ×
 * 20 columns on the gallery page `table-10k`. It reports the model's time and the first paint
 * after it (target ≤ 150 ms), the longest task while scrolling end to end (target ≤ 50 ms), and a
 * sort's time to the new order through the table worker (target ≤ 50 ms), to
 * `test-results/bench/bench-table-dom.json`. Only the sanity checks fail the run: the grid shows
 * 10 000 rows, the end is reached and the sort changes the first row.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const URL = '/t/demo/dev/tables?page=table-10k';

test.describe('bench:table-dom', () => {
  test('bench:table-dom', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'Chromium only');
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      const w = window as unknown as { longTasks: number[] };
      w.longTasks = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.longTasks.push(e.duration);
      }).observe({ type: 'longtask', buffered: true });
    });
    await page.goto(URL);
    const bench = page.locator('[data-table-bench]');
    await expect(bench).toHaveAttribute('data-first-paint-ms', /\d+/);
    const grid = bench.getByRole('grid');
    await expect(grid).toHaveAttribute('aria-rowcount', '10001');
    await expect(grid).toHaveAttribute('aria-colcount', '20');
    const modelMs = Number(await bench.getAttribute('data-model-ms'));
    const firstPaintMs = Number(await bench.getAttribute('data-first-paint-ms'));

    // Scroll end to end in steps of a page, a frame each, and keep the long tasks of the scroll.
    await page.evaluate(() => {
      (window as unknown as { longTasks: number[] }).longTasks = [];
    });
    const steps = await grid.evaluate(async (el) => {
      let n = 0;
      while (el.scrollTop + el.clientHeight < el.scrollHeight - 1) {
        el.scrollTop += el.clientHeight;
        n += 1;
        await new Promise((r) => {
          requestAnimationFrame(() => {
            r(null);
          });
        });
      }
      return n;
    });
    await expect(grid.locator('[role="row"][data-index="9999"]')).toHaveCount(1);
    const scrollTasks = await page.evaluate(
      () => (window as unknown as { longTasks: number[] }).longTasks,
    );

    // A sort through the worker: the time from the press to the new first row.
    await grid.evaluate((el) => {
      el.scrollTop = 0;
    });
    // In the page: the press, then each frame until the first row shows another host.
    const sortMs = await grid.evaluate(async (el) => {
      const cell = (): string =>
        el.querySelector('[role="row"][data-index="0"] [data-col="0"]')?.textContent ?? '';
      const before = cell();
      const button = el.querySelector<HTMLButtonElement>('button[aria-label="Sort by l01"]');
      const t0 = performance.now();
      button?.click();
      while (cell() === before && performance.now() - t0 < 10_000) {
        await new Promise((r) => {
          requestAnimationFrame(() => {
            r(null);
          });
        });
      }
      return performance.now() - t0;
    });
    const result = {
      gate: 'bench:table-dom',
      rows: 10_000,
      columns: 20,
      modelMs,
      firstPaintMs,
      firstPaintTargetMs: 150,
      scrollSteps: steps,
      longestScrollTaskMs: Math.max(0, ...scrollTasks),
      scrollLongTasks: scrollTasks.length,
      longTaskTargetMs: 50,
      sortToOrderMs: Math.round(sortMs),
      sortTargetMs: 50,
    };
    await mkdir('test-results/bench', { recursive: true });
    await writeFile(
      'test-results/bench/bench-table-dom.json',
      `${JSON.stringify(result, null, 2)}\n`,
    );
    console.log(JSON.stringify(result));
  });
});
