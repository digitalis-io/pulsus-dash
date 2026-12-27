/**
 * e2e:panel-fields-editor (#565 part A; VIZ-140, VIZ-144, T28 §4.2, Chromium) against the PulsusDB
 * fake through the http-mode BFF: by keyboard alone, an override of rx0 sets bits and the right axis;
 * the preview, the saved board and the board after a reload agree. Then the narrow, one-column
 * editor: the card fits, and closing with a draft asks once.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

test.describe('e2e:panel-fields-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  async function openEditor(page: Page): Promise<Locator> {
    await expect(panel(page, 'Network').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Network' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    await expect(editor.locator('[data-panel-preview] [data-frame-ready="true"]')).toHaveCount(1);
    return editor;
  }
  const board = (request: Parameters<typeof createBoard>[0], name: string): Promise<string> =>
    createBoard(request, `F6 ${name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Network',
        text: 'fields_net_bytes',
        grid: [0, 0, 12, 10],
        vis: { kind: 'line', unit: { id: 'bytes' }, legendFormat: '{{iface}}' },
      },
    ]);

  test('by keyboard: rx0 in bits on the right axis, saved', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await board(request, info.project.name);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page);
    const section = editor.locator('[data-overrides-section]');
    const { keyboard } = page;
    const card = section.getByRole('group', { name: /^Override 1\b/ });
    /** Adds a property from the card's menu: its control has the focus then. */
    const property = async (name: string): Promise<void> => {
      await card.getByRole('button', { name: 'Add property' }).focus();
      await keyboard.press('Enter');
      const item = page.getByRole('menuitem', { name, exact: true });
      await expect(item).toBeVisible();
      for (let k = 0; k < 8; k++) {
        if (await item.evaluate((el) => el === document.activeElement)) break;
        await keyboard.press('ArrowDown');
      }
      await expect(item).toBeFocused();
      await keyboard.press('Enter');
      await expect(page.getByRole('menu')).toHaveCount(0);
    };

    await section.getByRole('button', { name: 'Add override' }).focus();
    await keyboard.press('Enter');
    const name = card.getByRole('combobox', { name: 'Name' });
    await expect(name).toBeFocused();
    await keyboard.press('ControlOrMeta+a');
    await keyboard.type('rx0');
    await keyboard.press('Escape');
    await expect(editor).toBeVisible();
    await expect(card.locator('[data-match-chip]')).toHaveText('matches 1');

    await property('Unit');
    const unit = card.getByRole('button', { name: /^(?!Remove).*Unit$/ });
    await expect(unit).toBeFocused();
    await keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await keyboard.type('Bits (SI)');
    await expect(page.getByRole('option', { name: /^Bits \(SI\)/ })).toBeFocused();
    await keyboard.press('Enter');

    await property('Axis');
    await expect(card.getByRole('radio', { name: 'Left' })).toBeFocused();
    await keyboard.press('ArrowRight');
    await keyboard.press('Space');
    await expect(card.getByRole('radio', { name: 'Right' })).toBeChecked();

    // The preview's 3D key keeps clear of the right axis's labels: it is over the plot.
    const frame = editor.locator('[data-panel-preview] [data-chart-frame]');
    await expect
      .poll(() =>
        frame.evaluate((el) => {
          const [x = 0, , w = 0] = (el.getAttribute('data-plot') ?? '').split(',').map(Number);
          const key = el.querySelector('[data-view3d-button]')?.getBoundingClientRect();
          const band = el.clientWidth - x - w;
          return (
            key !== undefined && band > 24 && key.right <= el.getBoundingClientRect().left + x + w
          );
        }),
      )
      .toBe(true);

    // The focus stays with the card as it moves past another, and Remove can be undone.
    await section.getByRole('button', { name: 'Add override' }).focus();
    await keyboard.press('Enter');
    await keyboard.press('Escape');
    const menu = section.getByRole('button', { name: 'Override 2 menu' });
    await menu.focus();
    await keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Move up' })).toBeFocused();
    await keyboard.press('Enter');
    await expect(section.getByRole('button', { name: 'Override 1 menu' })).toBeFocused();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeFocused();
    await keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeFocused();
    await keyboard.press('Enter');
    await expect(section.getByRole('button', { name: 'Undo' })).toBeFocused();
    await expect(card.getByRole('combobox', { name: 'Name' })).toHaveValue('rx0');

    await keyboard.press('ControlOrMeta+s');
    const id = uid;
    const saved = async (): Promise<unknown> => {
      const r = await request.get(`${BOARDS_API}/${id}`);
      const b = (await r.json()) as { spec: { panels: { vis: { fields?: unknown } }[] } };
      return b.spec.panels[0]?.vis.fields;
    };
    await expect.poll(saved).toEqual({
      overrides: [
        {
          match: { by: 'name', name: 'rx0' },
          set: { unit: { id: 'bits' }, axisPlacement: 'right' },
        },
      ],
    });

    await page.goto(boardUrl(id));
    const net = panel(page, 'Network');
    await expect(net.locator('[data-frame-ready="true"]')).toHaveCount(1);
    const row = net
      .locator('[data-panel-legend="table"]')
      .getByRole('row')
      .filter({ hasText: 'rx0' });
    await expect(row).toContainText(/\d ?[kMG]?b\b/);
    await expect(net).toHaveAttribute('data-panel-style', /"side":"right"/);
  });

  test('the narrow editor: the card fits, and a draft is asked about', async ({
    page,
    request,
  }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 420, height: 900 });
    uid = await board(request, info.project.name);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page);
    const section = editor.locator('[data-overrides-section]');
    await section.getByRole('button', { name: 'Add override' }).click();
    await page.keyboard.press('Escape');
    const card = section.getByRole('group', { name: /^Override 1\b/ });
    for (const p of ['Unit', 'Axis']) {
      await card.getByRole('button', { name: 'Add property' }).click();
      await page.getByRole('menuitem', { name: p, exact: true }).click();
      await expect(page.getByRole('menu')).toHaveCount(0);
    }
    // Nothing runs past the card's edge.
    const over = await card.evaluate((el) => {
      const right = el.getBoundingClientRect().right;
      return [...el.querySelectorAll('input, button, p')].filter(
        (x) => x.getBoundingClientRect().right > right + 1,
      ).length;
    });
    expect(over).toBe(0);
    const done = editor.getByRole('button', { name: 'Done' });
    await done.click();
    await expect(card.getByRole('alert')).toBeInViewport();
    await done.click();
    await expect(editor).toHaveCount(0);
  });
});
