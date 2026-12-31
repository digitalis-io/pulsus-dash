/**
 * `bench:boxes-1e4` (ADR-0100), report only, in the engine config's `bench` project: 10,000 boxes,
 * 2,000 ribbons with running dashes and 40 names, standing. Three seconds at rest (only the dashes
 * run), three of an orbit by hand, and the turn; the pictures' intervals, the worker's time a
 * picture and the page's long tasks, on the browser's GPU. Then with nothing moving: no picture.
 *
 * The same for the map of calls, the size a page shows. The results go to `test-results/bench/boxes-1e4.json`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { GALLERY_URL, waitReady } from './helpers.ts';

interface Seen {
  presents: number[];
  worker: number[];
  long: number[];
}

const quantile = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round((s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN) * 100) / 100;
};

/** Not the helpers' `open`: its fixed clock takes the page's performance entries away. */
async function open(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitReady(page, url);
}

/** What was presented while `act` ran. */
async function during(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as { __seen: Seen; __off: () => void };
    const seen: Seen = { presents: [], worker: [], long: [] };
    const o = new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        if (e.name === 'chart-present') seen.presents.push(e.startTime);
        else if (e.name === 'chart-draw') seen.worker.push(e.duration);
        else if (e.entryType === 'longtask') seen.long.push(e.duration);
      }
    });
    o.observe({ entryTypes: ['mark', 'measure', 'longtask'] });
    w.__seen = seen;
    w.__off = () => {
      o.disconnect();
    };
  });
  await act();
  const s = await page.evaluate(() => {
    const w = window as unknown as { __seen: Seen; __off: () => void };
    w.__off();
    return w.__seen;
  });
  const gaps = s.presents.slice(1).map((t, i) => t - (s.presents[i] ?? t));
  return {
    pictures: s.presents.length,
    gapP50: quantile(gaps, 0.5),
    gapP95: quantile(gaps, 0.95),
    gapMax: quantile(gaps, 1),
    workerP50: quantile(s.worker, 0.5),
    workerP95: quantile(s.worker, 0.95),
    longTasks: s.long.length,
  };
}

test('bench:boxes-1e4 (report only)', async ({ page }, info) => {
  test.skip(info.project.name !== 'bench', 'the bench project');
  test.setTimeout(5 * 60_000);
  const scene = page.locator('[data-box-scene]');
  const results: Record<string, unknown> = {};
  for (const [leg, query] of [
    ['webgl2', '&scene=most&engine=wasm&mode=t2'],
    ['webgpu', '&scene=most&engine=wasm'],
    ['webgl2 map', '&scene=map&engine=wasm&mode=t2'],
    ['webgpu map', '&scene=map&engine=wasm'],
  ] as const) {
    await open(page, `${GALLERY_URL}&set=boxes${query}`);
    const turn = await during(page, async () => {
      await page.getByRole('radio', { name: '3D' }).click();
      await expect(scene).toHaveAttribute('data-box-scene', 'shown', { timeout: 60_000 });
      await page.waitForTimeout(600);
    });
    const b = await scene.boundingBox();
    if (b === null) throw new Error('no scene');
    const rest = await during(page, () => page.waitForTimeout(3_000));
    const orbit = await during(page, async () => {
      await page.mouse.move(b.x + 300, b.y + 300);
      await page.mouse.down();
      for (const end = Date.now() + 3_000, from = Date.now(); Date.now() < end;) {
        const k = (Date.now() - from) / 3_000;
        await page.mouse.move(b.x + 300 + 400 * Math.sin(3 * k), b.y + 300 + 40 * k);
      }
      await page.mouse.up();
    });
    await open(page, `${GALLERY_URL}&set=boxes&still=1${query}`);
    await page.getByRole('radio', { name: '3D' }).click();
    await expect(scene).toHaveAttribute('data-box-scene', 'shown', { timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const still = await during(page, () => page.waitForTimeout(1_000));
    results[leg] = {
      engine: await scene.locator('canvas[data-engine]').getAttribute('data-engine'),
      adapter: await page.locator('html').getAttribute('data-dash-adapter'),
      turn,
      rest,
      orbit,
      still: still.pictures,
    };
    expect.soft(still.pictures, `${leg}: pictures while nothing moves`).toBe(0);
  }
  mkdirSync('test-results/bench', { recursive: true });
  writeFileSync('test-results/bench/boxes-1e4.json', JSON.stringify(results, null, 2));
  console.log(`bench:boxes-1e4 ${JSON.stringify(results)}`);
});
