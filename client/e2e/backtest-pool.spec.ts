/**
 * `e2e:backtest-pool-isolation` (#673 §5; r1 #7, T03-026): the harness's backtest pool on real
 * shard workers, in a cross-origin-isolated page (A: the data in SharedArrayBuffers) and in one
 * whose COOP/COEP headers are stripped (B: the shards loaded by copy). Both pools' figures for 20
 * thresholds deep-equal the main thread's `figures(simulate())`. Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { DEV_SERVER, NEEDS_BFF, PREVIEW } from './bff.ts';

const URL = `${DEV_SERVER}/t/demo/dev/backtest-drag?series=50&ticks=20001&parity=20`;

async function parity(page: Page): Promise<{ isolated: boolean; equal: boolean; workers: number }> {
  await page.goto(URL);
  const h = page.locator('[data-backtest-harness]');
  await expect(h).toHaveAttribute('data-parity', /^(equal|different)$/, { timeout: 120_000 });
  return {
    isolated: (await h.getAttribute('data-isolated')) === 'true',
    equal: (await h.getAttribute('data-parity')) === 'equal',
    workers: Number(await h.getAttribute('data-workers')),
  };
}

test.describe('e2e:backtest-pool-isolation', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  test('isolated and not: equal to the main thread', async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium', 'Chromium only');
    test.setTimeout(240_000);
    const a = await parity(page);
    expect(a).toEqual({ isolated: true, equal: true, workers: a.workers });
    expect(a.workers).toBeGreaterThan(0);

    await page.route('**/*', async (route) => {
      const r = await route.fetch();
      const headers = { ...r.headers() };
      delete headers['cross-origin-opener-policy'];
      delete headers['cross-origin-embedder-policy'];
      await route.fulfill({ response: r, headers });
    });
    const b = await parity(page);
    expect(b).toEqual({ isolated: false, equal: true, workers: b.workers });
    expect(b.workers).toBeGreaterThan(0);
  });
});
