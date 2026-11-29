/**
 * `golden:log-stream` (T26 §10 "look"; T26-005, VIZ-067): the log harness page `log-minimap`
 * (errors banded, the box mid-way) in dark, light and forced colours. Chromium only (pixel goldens,
 * T05-005), like `golden-inspector.spec.ts`.
 */
import { expect, test } from '@playwright/test';
import { waitReady } from './helpers.ts';
import { BENCH_URL } from './logStreamBench.ts';

test.describe('golden:log-stream', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('golden:log-stream log-minimap', async ({ page }) => {
    test.setTimeout(120_000);
    const url = `${BENCH_URL}?page=log-minimap`;
    await page.goto(url);
    await waitReady(page, url);
    await page.locator('[data-prefilled="true"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const root = page.locator('[data-log-stream]');
    const canvas = page.locator('[data-log-minimap-canvas]');
    await expect(page.locator('[data-log-minimap-box]')).toHaveAttribute('data-top', /^[1-9]\d*$/);
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    for (const theme of ['dark', 'light', 'forced'] as const) {
      const before = Number(await canvas.getAttribute('data-draws'));
      const changed =
        theme === 'forced' ||
        (await page.evaluate((t) => document.documentElement.dataset['theme'] !== t, theme));
      if (theme === 'forced') await page.emulateMedia({ forcedColors: 'active' });
      else {
        await page.emulateMedia({ forcedColors: 'none' });
        await page.evaluate((t) => {
          document.documentElement.dataset['theme'] = t;
        }, theme);
      }
      // A theme change redraws the strip (T26-005).
      if (changed) {
        await expect
          .poll(async () => Number(await canvas.getAttribute('data-draws')))
          .toBeGreaterThan(before);
      }
      await expect(root).toHaveScreenshot(`log-minimap-${theme}.png`, { animations: 'disabled' });
    }
  });
});
