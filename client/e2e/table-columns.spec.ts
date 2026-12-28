/**
 * `e2e:table-columns` (#888 A3b; T22-024 to T22-026, T28 §4.2, VIZ-140, VIZ-144): the columns of a joined
 * table (the `table-*` transcripts) get names, units and a date of their own, by keyboard, against the
 * PulsusDB fake through the http-mode BFF. "Name and format…" in the panel editor's Columns list and the
 * menu of a header in the preview and on the board each store one override of the column's id; it
 * survives a save and a reload, the sort, the filter and the hidden column go by the id, and the CSV has
 * the new names over the raw numbers.
 */
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The board spec version that gives a table fields (a save stores it or a later one). */
const VERSION = 36;

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off&tz=UTC`;

const headers = (grid: Locator): Promise<string[]> =>
  grid
    .getByRole('columnheader', { includeHidden: true })
    .evaluateAll((hs) => hs.map((h) => h.querySelector('[data-text]')?.textContent ?? ''));

const cells = (grid: Locator): Promise<string[][]> =>
  grid
    .locator('[role="row"][data-index]')
    .evaluateAll((rs) =>
      rs.map((r) => [...r.querySelectorAll('[role="gridcell"]')].map((c) => c.textContent.trim())),
    );

interface Stored {
  readonly schema_version: number;
  readonly spec: { readonly panels: readonly { readonly vis: Record<string, unknown> }[] };
}

/** The focus goes down `items` of the open menu, by its keys, and Enter chooses. */
async function chooseByKey(page: Page, item: string): Promise<void> {
  const target = page.getByRole('menuitem', { name: item, exact: true });
  await expect(target).toBeVisible();
  for (let i = 0; i < 14; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(target).toBeFocused();
  await page.keyboard.press('Enter');
}

test.describe('e2e:table-columns (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:table-columns', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `TC ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Hosts',
        text: '',
        grid: [0, 0, 8, 10],
        queries: [
          { ref: 'A', lang: 'promql', text: 'table_cpu' },
          { ref: 'B', lang: 'promql', text: 'table_mem' },
        ],
        vis: {
          kind: 'table',
          options: {
            joinBy: ['instance'],
            sort: [{ field: 'Last #B', dir: 'desc' }],
            filters: [{ field: 'Last #A', op: 'cmp', cmp: '>=', value: 3 }],
          },
        },
      },
    ]);
    const stored = async (): Promise<Stored> =>
      (await (await request.get(`${BOARDS_API}/${uid ?? ''}`)).json()) as Stored;
    await page.goto(boardUrl(uid));
    const grid = page.getByRole('grid', { name: 'Hosts' }).first();
    await expect
      .poll(() => cells(grid))
      .toEqual([
        ['a:9100', '30', '0.5'],
        ['b:9100', '3', '0.25'],
        ['c:9100', '9', ''],
      ]);

    // The panel editor: Name and format… beside Last #B, by keyboard.
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Hosts' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const open = editor.getByRole('button', { name: 'Name and format of Last #B' });
    await open.focus();
    await page.keyboard.press('Enter');
    const card = editor.getByRole('group', { name: 'Override 1: Last #B' });
    await expect(card.getByRole('textbox', { name: 'Display name' })).toBeFocused();
    await expect(card).toContainText('Not saved yet');
    await page.keyboard.type('Memory');
    await expect(card).not.toContainText('Not saved yet');
    await expect(card).toContainText('matches 1');
    const preview = editor.locator('[data-panel-preview]').getByRole('grid');
    await expect.poll(() => headers(preview)).toEqual(['instance', 'Last #A', 'Memory']);
    // Its unit, by the keys of the list.
    const unit = card.getByRole('button', { name: /^(?!Remove).*Unit$/ });
    await unit.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    // The first percent, then the one of 0 to 1.
    await page.keyboard.type('Percent');
    await expect(page.getByRole('option', { name: /^Percent \(0–100\)/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: /^Percent \(0–1\)/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect
      .poll(async () => (await cells(preview)).map((r) => r[2]))
      .toEqual(['50 %', '25 %', '']);

    // The header's own menu in the preview: a date for Last #A.
    const header = preview.locator('[data-field="Last #A"]');
    await header.focus();
    await page.keyboard.press('Enter');
    await chooseByKey(page, 'Unit…');
    const form = page.getByRole('dialog', { name: /^Last #A/ });
    await expect(form.getByRole('button', { name: /Unit$/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Date from sec');
    await expect(page.getByRole('option', { name: /^Date from seconds/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(form.getByRole('button', { name: /Date from seconds/ })).toBeVisible();
    // The list gives the focus back to its button as it closes; then Escape is the form's.
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(form.getByRole('button', { name: /Unit$/ })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(header).toBeFocused();
    await expect
      .poll(async () => (await cells(preview)).map((r) => r[1]))
      .toEqual(['1970-01-01 00:00:30', '1970-01-01 00:00:03', '1970-01-01 00:00:09']);
    await editor.getByRole('button', { name: 'Done' }).last().click();
    await expect(editor).toHaveCount(0);

    // On the board in Edit mode: its name.
    const own = grid.locator('[data-field="Last #A"]');
    await own.focus();
    await page.keyboard.press('Enter');
    await chooseByKey(page, 'Rename…');
    await expect(form.getByRole('textbox', { name: 'Name' })).toBeFocused();
    await page.keyboard.type('Seen');
    await page.keyboard.press('Enter');
    await expect(form).toHaveCount(0);
    await expect.poll(() => headers(grid)).toEqual(['instance', 'Seen', 'Memory']);

    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    const at = await stored();
    expect(at.schema_version).toBeGreaterThanOrEqual(VERSION);
    expect(at.spec.panels[0]?.vis).toEqual({
      kind: 'table',
      fields: {
        overrides: [
          {
            match: { by: 'name', name: 'Last #B' },
            set: { displayName: 'Memory', unit: { id: 'percentUnit' } },
          },
          {
            match: { by: 'name', name: 'Last #A' },
            set: { unit: { id: 'dateTimeSeconds' }, displayName: 'Seen' },
          },
        ],
      },
      options: {
        joinBy: ['instance'],
        sort: [{ field: 'Last #B', dir: 'desc' }],
        filters: [{ field: 'Last #A', op: 'cmp', cmp: '>=', value: 3 }],
      },
    });

    await page.reload();
    await expect.poll(() => headers(grid)).toEqual(['instance', 'Seen', 'Memory']);
    await expect(grid.locator('[data-field="Last #B"]')).toHaveAttribute('aria-sort', 'descending');
    await expect
      .poll(() => cells(grid))
      .toEqual([
        ['a:9100', '1970-01-01 00:00:30', '50 %'],
        ['b:9100', '1970-01-01 00:00:03', '25 %'],
        ['c:9100', '1970-01-01 00:00:09', ''],
      ]);
    // Hidden by its new name, and the CSV: the names shown over the raw numbers.
    await grid.getByRole('button', { name: 'Column menu: Memory' }).click();
    await page.getByRole('menuitem', { name: 'Hide' }).click();
    await expect.poll(() => headers(grid)).toEqual(['instance', 'Seen']);
    await page.getByRole('button', { name: 'Table actions: Hosts' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export CSV' }).click();
    const path = await (await download).path();
    expect((await readFile(path, 'utf8')).trim().split(/\r?\n/)).toEqual([
      'instance,Seen',
      'a:9100,30',
      'b:9100,3',
      'c:9100,9',
    ]);
  });
});
