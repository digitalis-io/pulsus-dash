/**
 * `golden:log-stream` (T26 §10, T05; #369 adds the harness page `log-json`): the log harness with
 * an open JSON tree (a container opened, a closed one, strings, numbers and literals as written)
 * and an open logfmt row, in dark, light and forced colours. Chromium only (pixel goldens,
 * T05-005), like `golden-gallery.spec.ts`. The minimap (#368), prettified rows (#370) and later
 * pages join this spec.
 */
import { expect, test, type Page } from '@playwright/test';
import { openBench } from './logStreamBench.ts';

const nodes = (page: Page, ord: number) =>
  page.locator(`[data-log-row][data-ord="${String(ord)}"]`).getByRole('treeitem');

test.describe('golden:log-stream', () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  test('golden:log-stream log-json', async ({ page }) => {
    test.setTimeout(90_000);
    await openBench(page, { page: 'log-json', total: 400, prefillTo: 400, latencyMs: 0 });
    // Row 0 is JSON, row 1 logfmt, row 2 plain (`jsonLine`).
    await page.locator('[data-log-row][data-ord="0"] [data-log-disclosure]').click();
    await nodes(page, 0)
      .filter({ hasText: /^http: / })
      .click();
    await page.locator('[data-log-row][data-ord="1"] [data-log-disclosure]').click();
    await expect(nodes(page, 0)).toHaveCount(13);
    await expect(nodes(page, 1)).toHaveCount(5);
    await page.mouse.move(0, 0);
    const list = page.locator('[data-log-scroller]');
    for (const theme of ['dark', 'light', 'forced'] as const) {
      if (theme === 'forced') await page.emulateMedia({ forcedColors: 'active' });
      else {
        await page.emulateMedia({ forcedColors: 'none' });
        await page.evaluate((t) => {
          document.documentElement.dataset['theme'] = t;
        }, theme);
      }
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      await expect(list).toHaveScreenshot(`log-json-${theme}.png`, { animations: 'disabled' });
    }
  });
});
