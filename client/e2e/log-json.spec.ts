/**
 * `e2e:log-json` (T26 §10, #369; the tree part, T26-006 to T26-008): a board Logs panel over the
 * fake's JSON lines (`logs-json-1h`): the disclosure opens the tree and never the Inspector, an
 * open unwrapped row is exactly `24 + 20 × n + 4` px, the tree has its roles, and → ← Esc work from
 * the row into the tree and back. Prettify JSON is #370's.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

/** 2026-01-01T12:00Z: the window of the log transcripts. */
const L0 = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;
const ROW = 24;
const NODE = 20;

function boardUrl(uid: string): string {
  const e = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  return `/t/demo/board/${uid}?from=${e(L0)}&to=${e(L0 + HOUR)}&refresh=off`;
}

const rows = (page: Page): Locator =>
  page.getByRole('list', { name: 'Log lines: J' }).locator('[data-log-row]');
const row = (page: Page, ord: number): Locator =>
  page
    .getByRole('list', { name: 'Log lines: J' })
    .locator(`[data-log-row][data-ord="${String(ord)}"]`);
const focusedText = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.textContent ?? null);
const focusedIsRow = (page: Page, ord: number): Promise<boolean> =>
  page.evaluate(
    (o) => document.activeElement?.matches(`[data-log-row][data-ord="${String(o)}"]`) === true,
    ord,
  );

test.describe('e2e:log-json (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('e2e:log-json', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const uid = await createBoard(request, `LJ ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'J',
        text: '{app="json"}',
        grid: [0, 0, 12, 10],
        lang: 'logql',
        vis: { kind: 'logs' },
      },
    ]);
    try {
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      await expect(rows(page)).toHaveCount(4);
      // Every row has the slot; the JSON and logfmt rows have the disclosure (`[]` has no node).
      for (let o = 0; o < 4; o += 1) {
        await expect(row(page, o).locator('[data-log-disclosure-slot]')).toHaveCount(1);
      }
      const has = await rows(page).evaluateAll((els) =>
        els.map((e) => e.querySelector('[data-log-disclosure]') !== null),
      );
      expect(has).toEqual([true, false, true, false]);

      // A press opens the tree without opening the Inspector.
      const button = row(page, 0).getByRole('button', { name: 'Expand line' });
      await button.click();
      await expect(row(page, 0).getByRole('button', { name: 'Collapse line' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await expect(page.locator('[data-inspector]')).toHaveCount(0);
      const tree = row(page, 0).getByRole('tree', { name: /^Fields of the line at / });
      const nodes = tree.getByRole('treeitem');
      await expect(nodes).toHaveText([
        'a: 1',
        'b: {…} 1 key',
        'd: "xé"',
        'e: 12345678901234567890',
      ]);
      expect((await row(page, 0).boundingBox())?.height).toBe(ROW + NODE * 4 + 4);
      expect((await nodes.first().boundingBox())?.height).toBe(NODE);
      // The next row starts right under the open one.
      const y0 = (await row(page, 0).boundingBox())?.y ?? 0;
      const y1 = (await row(page, 1).boundingBox())?.y ?? 0;
      expect(y1 - y0).toBe(ROW + NODE * 4 + 4);
      // The tree never reaches the Inspector either.
      await nodes.first().click();
      await expect(page.locator('[data-inspector]')).toHaveCount(0);

      // Keys: the row, → into the tree, → opens b, ← closes it, Esc back to the row.
      await row(page, 0).focus();
      await page.keyboard.press('ArrowRight');
      expect(await focusedText(page)).toBe('a: 1');
      await page.keyboard.press('ArrowDown');
      expect(await focusedText(page)).toBe('b: {…} 1 key');
      await page.keyboard.press('ArrowRight');
      await expect(nodes).toHaveCount(5);
      await expect(nodes.nth(1)).toHaveAttribute('aria-expanded', 'true');
      await expect(nodes.nth(2)).toHaveAttribute('aria-level', '2');
      expect((await row(page, 0).boundingBox())?.height).toBe(ROW + NODE * 5 + 4);
      await page.keyboard.press('ArrowRight');
      expect(await focusedText(page)).toBe('c: […] 3 items');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await expect(nodes).toHaveCount(4);
      await page.keyboard.press('Escape');
      expect(await focusedIsRow(page, 0)).toBe(true);
      // Esc in the tree did not reach the page: the board is still shown, nothing else closed.
      await expect(rows(page)).toHaveCount(4);
      await page.keyboard.press('ArrowLeft');
      await expect(row(page, 0).getByRole('tree')).toHaveCount(0);
      expect((await row(page, 0).boundingBox())?.height).toBe(ROW);
      // ↓ to the logfmt row (row 1 is `[]`), → opens its flat tree.
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      expect(await focusedIsRow(page, 2)).toBe(true);
      await page.keyboard.press('ArrowRight');
      await expect(row(page, 2).getByRole('treeitem')).toHaveText([
        'level: info',
        'msg: a b',
        'n: 3',
      ]);
      await expect(page.locator('[data-inspector]')).toHaveCount(0);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
