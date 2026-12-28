/**
 * `e2e:tile-fields` (#565 part C; T28-001, T28-003, T28 §4.2, T22-028, T22-032, VIZ-140): against the
 * PulsusDB fake through the http-mode BFF, a gauge's tile gets a unit and a maximum of its own in the panel
 * editor, by keyboard, whose card says that the panel's thresholds do not apply; saved and reloaded, the
 * tile, its Inspector and the table view agree on its own range, and the others keep theirs. A bar gauge,
 * a bar chart and a pie draw the names, decimals and ranges that are stored.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
/** The board spec version that gives these kinds fields (a save stores it or a later one). */
const VERSION = 39;
const GIB = 2 ** 30;

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

const steps = { direction: 'above', steps: [{ value: 80, state: 'watch', label: '' }] };
const named = (name: string, set: object) => ({ match: { by: 'name', name }, set });
const vis = (kind: string, more: object) => ({ kind, legendFormat: '{{of}}', ...more });

interface Stored {
  readonly schema_version: number;
  readonly spec: { readonly panels: readonly { readonly vis: Record<string, unknown> }[] };
}

test.describe('e2e:tile-fields (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:tile-fields', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    const unit = { id: 'percent' };
    uid = await createBoard(request, `TF ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Host',
        text: 'tile_fields',
        grid: [0, 0, 8, 8],
        vis: vis('gauge', { unit, thresholds: steps, options: { sort: 'label', layout: 'grid' } }),
      },
      {
        id: 'p-2',
        title: 'Bars',
        text: 'tile_fields',
        grid: [8, 0, 4, 8],
        vis: vis('bargauge', {
          unit,
          thresholds: steps,
          fields: {
            overrides: [named('mem', { unit: { id: 'bytes' }, max: 4 * GIB, displayName: 'RAM' })],
          },
          options: { sort: 'label' },
        }),
      },
      {
        id: 'p-3',
        title: 'Chart',
        text: 'tile_fields',
        grid: [0, 8, 6, 8],
        vis: vis('barchart', {
          fields: { overrides: [named('cpu', { decimals: 3, displayName: 'Processor' })] },
        }),
      },
      {
        id: 'p-4',
        title: 'Pie',
        text: 'tile_fields',
        grid: [6, 8, 6, 8],
        vis: vis('pie', {
          fields: { overrides: [named('mem', { decimals: 1, displayName: 'Memory' })] },
        }),
      },
    ]);
    const stored = async (): Promise<Stored> =>
      (await (await request.get(`${BOARDS_API}/${uid ?? ''}`)).json()) as Stored;
    await page.goto(boardUrl(uid));
    const tiles = panel(page, 'Host').locator('[data-stat-tile]');
    await expect(tiles).toHaveCount(3);
    // Before: bytes on a scale of percent, and failing its thresholds.
    await expect(tiles.nth(2)).toHaveAttribute('data-state', 'watch');

    // The editor, by keyboard: a unit and a maximum for mem.
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Host' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const add = editor.getByRole('button', { name: 'Add override' });
    await add.focus();
    await page.keyboard.press('Enter');
    const card = editor.getByRole('group', { name: /^Override 1/ });
    const name = card.getByRole('combobox', { name: 'Name' });
    await expect(name).toBeFocused();
    await name.fill('mem');
    await expect(card).toContainText('matches 1');
    await page.keyboard.press('Escape');
    const property = async (item: string): Promise<void> => {
      await card.getByRole('button', { name: 'Add property' }).focus();
      await page.keyboard.press('Enter');
      const target = page.getByRole('menuitem', { name: item, exact: true });
      await expect(target).toBeVisible();
      for (let i = 0; i < 10; i++) {
        if (await target.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press('ArrowDown');
      }
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menu')).toHaveCount(0);
    };
    await property('Unit');
    await expect(card.getByRole('button', { name: /^(?!Remove).*Unit$/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('option', { name: /^Percent \(0–100\)/ })).toBeVisible();
    await page.keyboard.type('Bytes (IEC)');
    await expect(page.getByRole('option', { name: /^Bytes \(IEC\)/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card).toContainText('The panel’s thresholds are in %, so they don’t apply here.');
    await property('Max');
    const max = card.getByRole('textbox', { name: 'Max' });
    await expect(max).toBeFocused();
    // The range that the tile has now.
    await expect(max).toHaveAttribute('placeholder', '5000000000');
    await page.keyboard.type(String(4 * GIB));
    const preview = editor.locator('[data-panel-preview] [data-stat-tile]');
    await expect(preview.nth(2)).toHaveAccessibleName('mem: 2 GiB, No thresholds');
    await editor.getByRole('button', { name: 'Done' }).last().click();
    await expect(editor).toHaveCount(0);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(async () => (await stored()).spec.panels[0]?.vis['fields'])
      .toEqual({ overrides: [named('mem', { unit: { id: 'bytes' }, max: 4 * GIB })] });
    expect((await stored()).schema_version).toBeGreaterThanOrEqual(VERSION);

    // After a reload: the tile, the Inspector and the table view agree.
    await page.goto(boardUrl(uid));
    await expect(tiles).toHaveCount(3);
    await expect(tiles.nth(0)).toHaveAccessibleName('cpu: 87 %, Watch');
    await expect(tiles.nth(2)).toHaveAccessibleName('mem: 2 GiB, No thresholds');
    await tiles.nth(2).click();
    const aside = page.locator('[data-inspector]:not([data-closing])');
    await expect(aside.locator('[data-inspector-value]')).toContainText('2 GiB');
    await expect(aside).toContainText('0 B – 4 GiB');
    await expect(aside).toContainText('No thresholds');
    await page.keyboard.press('Escape');
    await expect(aside).toHaveCount(0);
    await tiles.nth(2).focus();
    await page.keyboard.press('Shift+T');
    const row = panel(page, 'Host').getByRole('row').filter({ hasText: 'mem' });
    await expect(row).toContainText('2 GiB');
    await expect(row).toContainText('4 GiB');
    await expect(row).toContainText('No thresholds');
    await page.keyboard.press('Shift+T');

    // The other kinds, as stored.
    const options = (title: string): Locator => panel(page, title).getByRole('option');
    await expect(options('Bars').filter({ hasText: 'RAM' })).toHaveText(
      'RAM: 2 GiB, No thresholds',
    );
    await expect(options('Bars').filter({ hasText: 'cpu' })).toHaveText(/^cpu: 87 %, Watch$/);
    await expect(options('Chart').filter({ hasText: 'Processor' })).toHaveText('Processor: 87.000');
    await expect(panel(page, 'Pie').locator('[data-pie-legend]')).toContainText('Memory2.1G');
  });
});
