/**
 * `golden:log-stream` (T26 §10, T05; #369 adds the harness page `log-json`): the log harness with
 * an open JSON tree (a container opened, a closed one, strings, numbers and literals as written)
 * and an open logfmt row, in dark, light and forced colours. Chromium only (pixel goldens,
 * T05-005), like `golden-gallery.spec.ts`. #368 adds the page `log-minimap` (errors banded, the
 * box mid-way); #370 the page `log-json` with Prettify JSON on (`log-json-pretty`: printed JSON
 * rows between logfmt and plain rows, one of them open); #372 the page `log-dedupe` (runs of equal
 * lines folded under Exact, with their ×n badges); #729 the page `log-dedupe` filtered with
 * Context lines (`log-context`: hits with their accent bar, muted context rows and a 29 px gap row
 * with its hairline rule); #376 the page `log-patterns` (Show › Patterns on the patterns fixture:
 * NEW badges, counts, sparklines, an unverified row, a long template and the summary line); #379
 * the page `log-scrollbar` (minimap off: the scrollbar column, its thumb mid-way); later pages
 * join this spec; `log-own-time` (T26-012): lines with and without a time of their own, as rows, wrapped in a narrow panel,
 * and as on a phone.
 */
import { expect, test, type Page } from '@playwright/test';
import { waitReady } from './helpers.ts';
import { BENCH_URL, openBench, scrollBy } from './logStreamBench.ts';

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
    await scrollBy(page, 380);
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

test.describe('golden:log-stream (log-context)', () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  // #729 (T26-023, T26-024): Filter lines `declined` with Context 2 on the dedupe page's 26-entry
  // cycle: the hits 4–5 and 30–31 with two rows each side, runs 2–7 and 28–33, after gaps of 2
  // and 20 rows.
  test('golden:log-stream log-context', async ({ page }) => {
    test.setTimeout(90_000);
    await openBench(page, {
      page: 'log-dedupe',
      total: 400,
      prefillTo: 400,
      latencyMs: 0,
      filter: 'declined',
      context: 2,
    });
    const derived = page.locator('[data-log-derived]');
    const rows = derived.locator('[data-log-row]');
    const ords = (sel: string) =>
      derived.locator(sel).evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-ord'))));
    await expect
      .poll(() => ords('[data-log-row]').then((o) => o.slice(0, 12)))
      .toEqual([2, 3, 4, 5, 6, 7, 28, 29, 30, 31, 32, 33]);
    expect((await ords('[data-log-row][data-log-hit]')).slice(0, 4)).toEqual([4, 5, 30, 31]);
    // A gap before the first run too (rows 0–1), then 8–27 before the second.
    expect((await ords('[data-log-row][data-log-gap]')).slice(0, 2)).toEqual([2, 28]);
    const row = (o: number) => derived.locator(`[data-log-row][data-ord="${String(o)}"]`);
    await expect(row(2)).toContainText('2 lines skipped');
    await expect(row(28)).toContainText('20 lines skipped');
    expect(await row(28).evaluate((e) => e.getBoundingClientRect().height)).toBe(29);
    expect(await row(3).getAttribute('data-log-context')).toBe('');
    await expect(rows.first()).toBeVisible();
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
      await expect(derived).toHaveScreenshot(`log-context-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});

test.describe('golden:log-stream (log-patterns)', () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  // #376 (T26-045 to T26-047, T26-049): the patterns list of `logPatternsFixture`: 8 rows, 2 NEW,
  // 1 unverified (no badge), a 180-character template cut with an ellipsis, a late spike, and the
  // summary ending "· 1 not checked".
  test('golden:log-stream log-patterns', async ({ page }) => {
    test.setTimeout(90_000);
    await openBench(page, { page: 'log-patterns', total: 400, prefillTo: 400, latencyMs: 0 });
    const root = page.locator('[data-log-stream]');
    await expect(root.locator('[data-pattern-row]')).toHaveCount(8);
    await expect(root.locator('[data-pattern-new]')).toHaveCount(2);
    await expect(root.locator('[data-pattern-summary]')).toHaveText(/· 1 not checked$/);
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
      await expect(root).toHaveScreenshot(`log-patterns-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});

test.describe('golden:log-stream (log-scrollbar)', () => {
  test.use({ viewport: { width: 1100, height: 560 } });

  // #379 (T26-065): with the minimap off, the 12 px column and the thumb at row 5 000 of
  // 10 000, which shows while the pointer is in the list (VL-029).
  test('golden:log-stream log-scrollbar', async ({ page }) => {
    test.setTimeout(90_000);
    const url = `${BENCH_URL}?page=log-scrollbar`;
    await page.goto(url);
    await waitReady(page, url);
    await page.locator('[data-prefilled="true"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const root = page.locator('[data-log-stream]');
    await expect(root.locator('[data-log-scrollbar-thumb]')).toBeVisible();
    await expect(root.locator('[data-log-row][data-ord="5000"]')).toBeVisible();
    // On the column, beside the track: no row and no thumb is pointed at.
    await root.locator('[data-log-scrollbar]').hover({ position: { x: 0, y: 20 } });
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
      await expect(root).toHaveScreenshot(`log-scrollbar-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});

test.describe('golden:log-stream (log-own-time)', () => {
  const LOOKS = [
    { name: 'log-own-time', width: 1100, config: {} },
    { name: 'log-own-time-narrow', width: 560, config: { wrap: true } },
    { name: 'log-own-time-phone', width: 390, config: { compact: true } },
  ] as const;
  for (const { name, width, config } of LOOKS) {
    test(`golden:log-stream ${name}`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height: 560 });
      const size = { total: 130, prefillTo: 130, latencyMs: 0 };
      await openBench(page, { page: 'log-own-time', ...size, ...config });
      await page.evaluate(() => document.fonts.ready);
      const root = page.locator('[data-log-stream]');
      const row = (ord: number) => root.locator(`[data-log-row][data-ord="${String(ord)}"]`);
      await expect(row(0).locator('[data-log-time]')).toHaveCount(0);
      await expect(row(2).locator('[data-log-time]')).toHaveCount(1);
      await page.mouse.move(0, 0);
      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((t) => {
          document.documentElement.dataset['theme'] = t;
        }, theme);
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
        await expect(root).toHaveScreenshot(`${name}-${theme}.png`, { animations: 'disabled' });
      }
    });
  }
});
