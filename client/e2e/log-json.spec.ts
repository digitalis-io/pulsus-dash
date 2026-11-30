/**
 * `e2e:log-json` (T26 §10; #369 the tree, T26-006 to T26-008; #370 prettify, T26-009, T26-010): a
 * board Logs panel over the fake's JSON lines (`logs-json-1h`): the disclosure opens the tree and
 * never the Inspector, an open unwrapped row is exactly `24 + 20 × n + 4` px, the tree has its
 * roles, and → ← Esc work from the row into the tree and back. Display › Prettify JSON shows fixture
 * J row 0 as 12 printed lines (a measured row), and a panel saved with `prettify: true` and
 * `minimap: false` starts prettified without the minimap; a viewer's toggle is not saved.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

/** 2026-01-01T12:00Z: the window of the log transcripts. */
const L0 = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;
const ROW = 24;
const NODE = 20;

function boardUrl(uid: string): string {
  const e = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
  return `/t/demo/board/${uid}?from=${e(L0)}&to=${e(L0 + HOUR)}&refresh=off`;
}

const rows = (page: Page, title = 'J'): Locator =>
  page.getByRole('list', { name: `Log lines: ${title}` }).locator('[data-log-row]');
const row = (page: Page, ord: number, title = 'J'): Locator =>
  page
    .getByRole('list', { name: `Log lines: ${title}` })
    .locator(`[data-log-row][data-ord="${String(ord)}"]`);
/** Fixture J row 0 printed (T26 §10). */
const J0_PRETTY =
  '{\n  "a": 1,\n  "b": {\n    "c": [\n      1,\n      2.50,\n      {}\n    ]\n  },\n' +
  '  "d": "x\\u00e9",\n  "e": 12345678901234567890\n}';
const lineOf = (page: Page, ord: number, title = 'J'): Promise<string | null> =>
  row(page, ord, title).locator('[data-log-line]').textContent();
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

  test('e2e:log-json prettify', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    const uid = await createBoard(request, `LJP ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'J',
        text: '{app="json"}',
        grid: [0, 0, 6, 12],
        lang: 'logql',
        vis: { kind: 'logs' },
      },
      {
        id: 'p-2',
        title: 'Saved',
        text: '{app="json"}',
        grid: [6, 0, 6, 12],
        lang: 'logql',
        vis: { kind: 'logs', options: { prettify: true, minimap: false } },
      },
    ]);
    try {
      await page.goto(boardUrl(uid));
      await page.locator('html[data-shell-ready="true"]').waitFor();
      await expect(rows(page)).toHaveCount(4);
      await expect(rows(page, 'Saved')).toHaveCount(4);

      // The saved panel starts prettified, without the minimap.
      const saved = page.locator('[data-panel-id="p-2"]');
      expect(await lineOf(page, 0, 'Saved')).toBe(J0_PRETTY);
      await expect(saved.locator('[data-log-minimap]')).toHaveCount(0);
      expect((await row(page, 0, 'Saved').boundingBox())?.height).toBe(ROW * 12);
      const s0 = (await row(page, 0, 'Saved').boundingBox())?.y ?? 0;
      const s1 = (await row(page, 1, 'Saved').boundingBox())?.y ?? 0;
      expect(s1 - s0).toBe(ROW * 12);
      // `[]` stays one line; logfmt and plain rows are unchanged.
      expect(await lineOf(page, 1, 'Saved')).toBe('[]');
      expect(await lineOf(page, 2, 'Saved')).toBe('level=info msg="a b" n=3');
      expect((await row(page, 2, 'Saved').boundingBox())?.height).toBe(ROW);

      // The unsaved panel: raw, then Display › Prettify JSON prints row 0 in 12 lines.
      const panel = page.locator('[data-panel-id="p-1"]');
      expect(await lineOf(page, 0)).toBe(
        '{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\\u00e9","e":12345678901234567890}',
      );
      await expect(panel.locator('[data-log-minimap]')).toHaveCount(1);
      await panel.getByRole('button', { name: 'Display' }).click();
      const item = page.getByRole('menuitemcheckbox', { name: 'Prettify JSON' });
      await expect(item).toHaveAttribute('aria-checked', 'false');
      // Space toggles and keeps the menu open; Esc closes it (keyboard only).
      await item.focus();
      await page.keyboard.press('Space');
      await expect(item).toHaveAttribute('aria-checked', 'true');
      await page.keyboard.press('Escape');
      await expect(item).toHaveCount(0);
      await expect.poll(() => lineOf(page, 0)).toBe(J0_PRETTY);
      await expect.poll(async () => (await row(page, 0).boundingBox())?.height).toBe(ROW * 12);
      // The tree still reads the raw line, under the printed text.
      await row(page, 0).getByRole('button', { name: 'Expand line' }).click();
      await expect(row(page, 0).getByRole('treeitem')).toHaveCount(4);
      await expect
        .poll(async () => (await row(page, 0).boundingBox())?.height)
        .toBe(ROW * 12 + NODE * 4 + 4);

      // A viewer's toggle is the session's only: the saved board is unchanged.
      const got = await request.get(`${BOARDS_API}/${uid}`);
      const board = (await got.json()) as { spec: { panels: { vis: unknown }[] } };
      expect(board.spec.panels[0]?.vis).toEqual({ kind: 'logs' });
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
