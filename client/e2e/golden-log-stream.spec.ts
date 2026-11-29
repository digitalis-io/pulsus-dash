/**
 * `golden:log-stream` (T26 §10, T05; #369 adds the harness page `log-json`): the log harness with
 * an open JSON tree (a container opened, a closed one, strings, numbers and literals as written)
 * and an open logfmt row, in dark, light and forced colours. Chromium only (pixel goldens,
 * T05-005), like `golden-gallery.spec.ts`. #368 adds the page `log-minimap` (errors banded, the
 * box mid-way); #370 the page `log-json` with Prettify JSON on (`log-json-pretty`: printed JSON
 * rows between logfmt and plain rows, one of them open); #372 the page `log-dedupe` (runs of equal
 * lines folded under Exact, with their ×n badges); later pages join this spec.
 */
import { expect, test, type Page } from '@playwright/test';
import { waitReady } from './helpers.ts';
import { BENCH_URL, openBench } from './logStreamBench.ts';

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

  // #370 (T26-009): printed JSON rows (measured, 100 lines at most) between unchanged logfmt and
  // plain rows; the first row open, its tree under the printed text.
  test('golden:log-stream log-json-pretty', async ({ page }) => {
    test.setTimeout(90_000);
    await openBench(page, {
      page: 'log-json',
      total: 400,
      prefillTo: 400,
      latencyMs: 0,
      prettify: true,
    });
    await expect(page.locator('[data-log-row][data-ord="0"]')).toHaveAttribute('data-pretty', '');
    await page.locator('[data-log-row][data-ord="0"] [data-log-disclosure]').click();
    await expect(nodes(page, 0)).toHaveCount(9);
    await page.mouse.move(0, 0);
    const list = page.locator('[data-log-scroller]');
    // The end of the printed row, its tree, the logfmt and plain rows and the next printed row.
    await list.evaluate((el) => {
      el.scrollTop = 380;
    });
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
      await expect(list).toHaveScreenshot(`log-json-pretty-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});

test.describe('golden:log-stream (log-minimap)', () => {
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

test.describe('golden:log-stream (log-dedupe)', () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  // #372 (T26-024): Exact folds runs of equal lines; the ×n badge after the time.
  test('golden:log-stream log-dedupe', async ({ page }) => {
    test.setTimeout(90_000);
    await openBench(page, {
      page: 'log-dedupe',
      total: 400,
      prefillTo: 400,
      latencyMs: 0,
      dedupe: 'exact',
    });
    const derived = page.locator('[data-log-derived]');
    await expect(derived.locator('[data-log-dupes]').first()).toHaveText('×3');
    await page.mouse.move(0, 0);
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
      await expect(derived).toHaveScreenshot(`log-dedupe-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});
