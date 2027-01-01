/**
 * `e2e:board-history` (SRF-023): the ways to a board's history, its rows with the mouse and the keyboard, and the note of a
 * save, on the stub.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

const list = (page: Page) =>
  page.getByRole('region', { name: 'Versions of the board, newest first' });
const row = (page: Page, n: number) => list(page).locator(`[data-version="${String(n)}"]`);
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('e2e:board-history', () => {
  test('from the board’s button, and back to the board', async ({ page }) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await expect(page).toHaveURL(/\/board\/b-1\/history\?from=now-6h/);
    await expect(row(page, 14)).toContainText('Changed the query of Request rate');
    await expect(row(page, 14)).toContainText('Live');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await crumbs.getByRole('link', { name: 'Service overview' }).click();
    await expect(page).toHaveURL(/\/board\/b-1\?from=now-6h/);
  });

  test('from the menu of a board in the list', async ({ page }) => {
    await open(page, '/t/demo/boards');
    const main = page.getByRole('main');
    await main.getByRole('button', { name: 'Actions for Checkout latency' }).click();
    await page.getByRole('menuitem', { name: 'History' }).click();
    await expect(page).toHaveURL(/\/board\/b-2\/history\?/);
    await expect(row(page, 1)).toContainText('Made the board');
  });

  test('the saves of one person open and close with the keyboard', async ({ page }) => {
    await open(page, '/t/demo/board/b-1/history');
    await list(page).getByRole('button', { name: 'Show the 5 saves' }).focus();
    await page.keyboard.press('Enter');
    await expect(row(page, 12)).toContainText('Made Request latency a heatmap (was a line chart)');
    await expect(row(page, 8)).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(row(page, 12)).toHaveCount(0);
  });

  test('a save with a note is the newest row', async ({ page }) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Edit board' }).click();
    const note = page.getByLabel('What changed? (optional)');
    const discard = page.getByRole('button', { name: 'Discard' });
    await expect(note).toBeHidden();
    const before = await discard.boundingBox();
    await page.getByRole('button', { name: 'Add section' }).click();
    await expect(note).toBeVisible();
    // The first change moves nothing in the toolbar.
    expect(await discard.boundingBox()).toEqual(before);
    await note.fill('room for the hosts');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    await expect(note).toBeHidden();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await expect(row(page, 15)).toContainText('Added the section');
    await expect(row(page, 15)).toContainText('room for the hosts');
    await expect(row(page, 15)).toContainText('Live');
    await expect(row(page, 14)).not.toContainText('Live');
  });

  test('a version is restored with the keyboard, and Undo takes it back', async ({ page }) => {
    // A style sheet that is taken into another one mustn't lose its pictures.
    const missing: string[] = [];
    page.on('response', (r) => {
      if (r.status() === 404) missing.push(r.url());
    });
    await open(page, '/t/demo/board/b-1/history');
    await expect(row(page, 14).getByRole('button', { name: /^Restore/ })).toHaveCount(0);
    const restore = row(page, 13).getByRole('button', { name: 'Restore version 13…' });
    await restore.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Restore version 13?' });
    await expect(dialog).toContainText('Request rate gets its earlier query back');
    await dialog.getByLabel('Why? (optional)').fill('quieter');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(row(page, 15)).toContainText('Restored version 13');
    await expect(row(page, 15)).toContainText('quieter');
    await expect(row(page, 15)).toContainText('Live');
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, 16)).toContainText('Restored version 14');
    expect(missing).toEqual([]);
    await expect(list(page)).toBeFocused();
  });

  for (const theme of ['dark', 'light'] as const)
    for (const width of [1440, 390])
      test(`the dialog of a restore reads well: ${theme}, ${String(width)} px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await open(page, '/t/demo/board/b-1/history');
        await row(page, 5)
          .getByRole('button', { name: /^Restore/ })
          .click();
        const dialog = page.getByRole('dialog', { name: 'Restore version 5?' });
        await expect(dialog.getByRole('button', { name: 'Restore' })).toBeEnabled();
        await animationsDone(page);
        const r = await new AxeBuilder({ page }).include('[role=dialog]').withTags(TAGS).analyze();
        expect(r.violations.map((v) => v.id)).toEqual([]);
        await page.screenshot({ path: test.info().outputPath('dialog.png') });
      });

  for (const theme of ['dark', 'light'] as const)
    for (const width of [1440, 1000, 390])
      test(`reads well for everyone: ${theme}, ${String(width)} px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.addInitScript((t) => {
          localStorage.setItem('pulsus-dash.theme', t);
        }, theme);
        await open(page, '/t/demo/board/b-1/history');
        await list(page).getByRole('button', { name: 'Show the 5 saves' }).click();
        await animationsDone(page);
        const r = await new AxeBuilder({ page }).include('main').withTags(TAGS).analyze();
        expect(r.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
        const wider = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(wider).toBeLessThanOrEqual(0);
      });

  test('no sentence and no note is squeezed, however wide the window is', async ({ page }) => {
    await open(page, '/t/demo/board/b-1/history');
    await list(page).getByRole('button', { name: 'Show the 5 saves' }).click();
    for (const width of [390, 700, 900, 1000, 1100, 1200, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await animationsDone(page);
      // Each of its lines but the last has room for some words: no more lines than its length asks for.
      const squeezed = await list(page)
        .locator('li span[class*="text"]')
        .evaluateAll((els) =>
          els
            .filter((e) => e.getClientRects().length > 0)
            .map((e) => {
              const lines = Math.round(
                e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight),
              );
              return { lines, text: e.textContent };
            })
            .filter(({ lines, text }) => lines > 1 + Math.ceil(text.length / 30)),
        );
      expect(squeezed, String(width)).toEqual([]);
    }
  });
});
