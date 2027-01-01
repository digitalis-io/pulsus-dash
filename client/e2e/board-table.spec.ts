/**
 * `e2e:table-panel` (#414; T22 §4.7.11, VIZ-041, VIZ-042): a board table on the join fixture (the
 * `table-*` transcripts: query A over three instances, query B over two of them, joined by
 * `instance`) against the PulsusDB fake through the http-mode BFF. Sort, filter, resize, reorder
 * and hide in Edit mode survive a save and a reload; Copy as TSV and Export CSV hold the filtered
 * rows and the visible columns; a row click selects its members across panels (the line panel of
 * query A holds the row's A key) and opens the Inspector with the row's labels.
 */
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { xxh3Hex } from '../src/data/xxh3.ts';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
import { aside } from './inspectorBoards.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The board spec version that adds the table (a save stores it or a later one). */
const TABLE_VERSION = 19;

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** The series key of a label set (T04-004): xxh3 of the sorted pairs, each ended by 0xFF. */
function seriesKey(labels: Readonly<Record<string, string>>): string {
  const enc = new TextEncoder();
  const bytes: number[] = [];
  for (const k of Object.keys(labels).sort()) {
    bytes.push(...enc.encode(k), 0xff, ...enc.encode(labels[k] ?? ''), 0xff);
  }
  return xxh3Hex(Uint8Array.from(bytes));
}

async function headers(grid: Locator): Promise<string[]> {
  return (await grid.getByRole('columnheader').all()).length === 0
    ? []
    : grid
        .getByRole('columnheader')
        .evaluateAll((hs) => hs.map((h) => (h as HTMLElement).dataset['field'] ?? ''));
}

/** The text of every body row's cells, in shown order. */
async function rows(grid: Locator): Promise<string[][]> {
  return grid
    .locator('[role="row"][data-index]')
    .evaluateAll((rs) =>
      rs
        .sort(
          (a, b) =>
            Number((a as HTMLElement).dataset['index']) -
            Number((b as HTMLElement).dataset['index']),
        )
        .map((r) => [...r.querySelectorAll('[role="gridcell"]')].map((c) => c.textContent.trim())),
    );
}

async function columnMenu(page: Page, grid: Locator, header: string, item: string): Promise<void> {
  await grid.getByRole('button', { name: `Column menu: ${header}` }).click();
  await page
    .getByRole('menu', { name: `Column menu: ${header}` })
    .getByRole('menuitem', { name: item })
    .click();
}

test.describe('e2e:table-panel (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('a saved filter that can’t be used is told at its column, which looks like the others', async ({
    page,
    request,
  }, info) => {
    const filters = [
      { field: 'instance', op: 'regex', pattern: '(?=a)' },
      { field: 'Last #A', op: 'cmp', cmp: '>', value: 5 },
    ];
    uid = await createBoard(request, `T2 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Hosts',
        text: '',
        grid: [0, 0, 8, 10],
        queries: [
          { ref: 'A', lang: 'promql', text: 'table_cpu' },
          { ref: 'B', lang: 'promql', text: 'table_mem' },
        ],
        vis: { kind: 'table', options: { joinBy: ['instance'], filters } },
      },
    ]);
    await page.goto(boardUrl(uid));
    const hosts = panel(page, 'Hosts');
    await expect(hosts.getByText('2 of 3 rows, 1 filter isn’t used')).toBeVisible();
    const head = hosts.getByRole('columnheader').and(page.locator('[data-field="instance"]'));
    const why = head.getByRole('button', { name: /^Not filtered: .*can’t be used here/ });
    const x = async (at: Locator) => (await at.boundingBox())?.x ?? NaN;
    // The name, the mark, the menu.
    const menu = head.getByRole('button', { name: 'Column menu: instance' });
    expect(await x(head.locator('[data-text]'))).toBeLessThan(await x(why));
    expect(await x(why)).toBeLessThan(await x(menu));
    await why.click();
    await expect(page.getByRole('dialog', { name: 'Filter instance' })).toBeVisible();
  });

  test('e2e:table-panel', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `T1 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Hosts',
        text: '',
        grid: [0, 0, 8, 10],
        queries: [
          { ref: 'A', lang: 'promql', text: 'table_cpu' },
          { ref: 'B', lang: 'promql', text: 'table_mem' },
        ],
        vis: { kind: 'table', options: { joinBy: ['instance'] } },
      },
      { id: 'p-2', title: 'CPU', text: 'table_cpu', grid: [8, 0, 4, 10], vis: { kind: 'line' } },
    ]);
    await page.goto(boardUrl(uid));
    const hosts = panel(page, 'Hosts');
    const grid = hosts.getByRole('grid', { name: 'Hosts' });
    await expect(hosts.getByText('3 of 3 rows')).toBeVisible();
    await expect.poll(() => headers(grid)).toEqual(['instance', 'Last #A', 'Last #B']);
    await expect
      .poll(() => rows(grid))
      .toEqual([
        ['a:9100', '30', '0.5'],
        ['b:9100', '3', '0.25'],
        ['c:9100', '9', ''],
      ]);

    await page.getByRole('button', { name: 'Edit board' }).click();
    // Sort by Last #A, descending.
    const sortA = grid.getByRole('button', { name: 'Sort by Last #A' });
    await sortA.click();
    await sortA.click();
    await expect(grid.getByRole('columnheader').nth(1)).toHaveAttribute('aria-sort', 'descending');
    // Filter Last #A ≥ 5.
    await columnMenu(page, grid, 'Last #A', 'Filter…');
    const filter = page.getByRole('dialog', { name: 'Filter Last #A' });
    // A number column opens on Comparison (the operator's default there), `>` first.
    await expect(filter.getByRole('button', { name: /Operator/ })).toContainText('Comparison');
    await filter.getByRole('button', { name: /^>\s*Comparison$/ }).click();
    await page.getByRole('option', { name: '≥', exact: true }).click();
    await filter.getByRole('textbox', { name: 'Value' }).fill('5');
    await filter.getByRole('button', { name: 'Apply' }).click();
    await expect(hosts.getByText('2 of 3 rows')).toBeVisible();
    // Resize instance by 2 × 8 px.
    const sep = grid.getByRole('separator', { name: 'Resize instance' });
    // The column shares the panel's spare room: focused, its separator says the width on screen.
    const least = Number(await sep.getAttribute('aria-valuenow'));
    await sep.focus();
    await expect(sep).not.toHaveAttribute('aria-valuenow', String(least));
    // A double click fits it to its contents, once and for all.
    await sep.dblclick();
    await expect
      .poll(async () => Number(await sep.getAttribute('aria-valuenow')))
      .toBeLessThan(least);
    const width = Number(await sep.getAttribute('aria-valuenow'));
    await sep.dblclick();
    await expect(sep).toHaveAttribute('aria-valuenow', String(width));
    await sep.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(sep).toHaveAttribute('aria-valuenow', String(width + 16));
    // Move instance right, then hide Last #B.
    await grid.getByRole('columnheader').first().focus();
    await page.keyboard.press('Alt+Shift+ArrowRight');
    await expect.poll(() => headers(grid)).toEqual(['Last #A', 'instance', 'Last #B']);
    await columnMenu(page, grid, 'Last #B', 'Hide');
    await expect.poll(() => headers(grid)).toEqual(['Last #A', 'instance']);

    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
    await page.reload();
    await expect(hosts.getByText('2 of 3 rows')).toBeVisible();
    await expect.poll(() => headers(grid)).toEqual(['Last #A', 'instance']);
    await expect(grid.getByRole('columnheader').first()).toHaveAttribute('aria-sort', 'descending');
    await expect(grid.getByRole('separator', { name: 'Resize instance' })).toHaveAttribute(
      'aria-valuenow',
      String(width + 16),
    );
    await expect
      .poll(() => rows(grid))
      .toEqual([
        ['30', 'a:9100'],
        ['9', 'c:9100'],
      ]);
    const stored = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
      schema_version: number;
    };
    expect(stored.schema_version).toBeGreaterThanOrEqual(TABLE_VERSION);

    // Copy as TSV and Export CSV: the filtered rows, the visible columns in shown order.
    await page.evaluate(() => {
      const w = window as unknown as { copied: string };
      w.copied = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: (s: string) => {
            w.copied = s;
            return Promise.resolve();
          },
        },
      });
    });
    await hosts.getByRole('button', { name: 'Table actions: Hosts' }).click();
    await page.getByRole('menuitem', { name: 'Copy as TSV' }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { copied: string }).copied))
      .toBe('Last #A\tinstance\n30\ta:9100\n9\tc:9100');
    await hosts.getByRole('button', { name: 'Table actions: Hosts' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export CSV' }).click();
    const path = await (await download).path();
    expect((await readFile(path, 'utf8')).trim().split(/\r?\n/)).toEqual([
      'Last #A,instance',
      '30,a:9100',
      '9,c:9100',
    ]);

    // A row click selects its members: the line panel holds query A's key of a:9100.
    const cpu = panel(page, 'CPU');
    await expect(cpu.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await grid.locator('[role="row"][data-index="0"]').click();
    const keyA = seriesKey({ __name__: 'table_cpu', instance: 'a:9100', job: 'api' });
    await expect
      .poll(async () =>
        (
          await cpu.locator('[data-chart-frame]').first().getAttribute('data-selection-keys')
        )?.split(','),
      )
      .toContain(keyA);
    await expect(grid.locator('[role="row"][data-index="0"]')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(aside(page)).toBeVisible();
    await expect(aside(page)).toContainText('instance');
    await expect(aside(page)).toContainText('a:9100');
  });
});
