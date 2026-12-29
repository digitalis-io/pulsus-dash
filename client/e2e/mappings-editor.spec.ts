/**
 * `e2e:mappings-editor` (#423; VIZ-141, VIZ-144, VIZ-067, T28-005, T28 §4.2): against the http-mode BFF, "0 is DOWN in
 * red" is set in the panel editor: by keys alone, saved and there after a reload; on a phone by touch, with nothing
 * wider than the screen and targets of 36 px; and for one column of a table from its header. The editor has no
 * accessibility violation in either theme.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard, type PanelInput } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';

const DOWN = {
  match: { kind: 'value', value: 0 },
  text: 'DOWN',
  colour: { role: 'state', state: 'failing' },
};
const UP = {
  match: { kind: 'value', value: 1 },
  text: 'UP',
  colour: { role: 'state', state: 'ok' },
};
const NAMED = { legendFormat: '{{service}}' };
const STAT: PanelInput = {
  id: 'p-1',
  title: 'Services',
  text: 'up',
  grid: [0, 0, 12, 8],
  vis: {
    kind: 'stat',
    ...NAMED,
    options: { layout: 'grid', textMode: 'valueAndName', sort: 'label' },
  },
};
const TABLE: PanelInput = { ...STAT, title: 'Table', vis: { kind: 'table', ...NAMED } };

async function openEditor(page: Page, title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Edit board' }).click();
  await page.getByRole('button', { name: `Panel menu: ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  await expect(editor.locator('[data-mappings-section]')).toBeVisible();
  return editor;
}

const names = (tiles: Locator): Promise<(string | null)[]> =>
  tiles.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));

test.describe('e2e:mappings-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  const axe = async (page: Page, include: string): Promise<void> => {
    for (const theme of ['light', 'dark']) {
      await page.evaluate((x) => {
        document.documentElement.dataset['theme'] = x;
      }, theme);
      const found = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .include(include)
        .analyze();
      expect(found.violations, theme).toEqual([]);
    }
  };

  test('by keys: a stat, saved and reloaded', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerValues(page);
    uid = await createBoard(request, `ME ${info.project.name} ${crypto.randomUUID()}`, [STAT]);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page, 'Services');
    const section = editor.locator('[data-mappings-section]');
    const { keyboard } = page;
    const row = (n: number) => section.getByRole('group').nth(n - 1);

    // The header, Up / down, then the field: from the section's own button two tabs.
    await section.getByRole('button', { name: 'Mappings', exact: true }).focus();
    await keyboard.press('Tab');
    await expect(section.getByRole('button', { name: /^Up \/ down/ })).toBeFocused();
    await keyboard.press('Tab');
    await expect(row(1).getByRole('textbox', { name: 'When' })).toBeFocused();
    // "0 is DOWN in red": eight keys.
    let keys = 0;
    for (const k of ['0', 'Tab', 'D', 'O', 'W', 'N', 'Tab', 'ArrowRight']) {
      await keyboard.press(k);
      keys += 1;
    }
    expect(keys).toBeLessThan(10);
    await expect(row(1)).toHaveAccessibleName('Mapping 1, 0 shows DOWN, Failing');
    await expect(row(1).getByRole('radio', { name: 'Failing' })).toBeFocused();
    await keyboard.press('Enter');
    await expect(row(2).getByRole('textbox', { name: 'When' })).toBeFocused();
    await keyboard.type('1');
    await keyboard.press('Enter');
    await keyboard.type('UP');
    await keyboard.press('Tab');
    for (let i = 0; i < 4; i++) await keyboard.press('ArrowRight');
    await expect(row(2)).toHaveAccessibleName('Mapping 2, 1 shows UP, OK');
    // The order by Alt and the arrows, there and back.
    await keyboard.press('Alt+ArrowUp');
    await expect(row(1)).toHaveAccessibleName('Mapping 1, 1 shows UP, OK');
    await expect(row(1).getByRole('radio', { name: 'OK' })).toBeFocused();
    await keyboard.press('Alt+ArrowDown');
    await expect(row(2)).toHaveAccessibleName('Mapping 2, 1 shows UP, OK');

    const preview = editor.locator('[data-panel-preview] [data-stat-tile]');
    const mapped = [
      'cart: DOWN, Failing',
      'checkout: UP, OK',
      'payments: UP, OK',
      'search: No data',
    ];
    await expect.poll(async () => (await names(preview)).slice(0, 3)).toEqual(mapped.slice(0, 3));
    // What is there now shows what it reads as.
    await expect(section.getByRole('button', { name: '1, 2 times: shows UP, OK' })).toBeVisible();
    await axe(page, '[data-mappings-section]');

    await keyboard.press('ControlOrMeta+s');
    const id = uid;
    await expect
      .poll(async () => {
        const r = await request.get(`${BOARDS_API}/${id}`);
        const b = (await r.json()) as { spec: { panels: { vis: { fields?: unknown } }[] } };
        return b.spec.panels[0]?.vis.fields;
      })
      .toEqual({ defaults: { mappings: [DOWN, UP] } });
    await page.goto(boardUrl(id));
    const tiles = panel(page, 'Services').locator('[data-stat-tile]');
    await expect(tiles).toHaveCount(4);
    expect((await names(tiles)).slice(0, 3)).toEqual(mapped.slice(0, 3));
    await expect(panel(page, 'Services')).toContainText('1 failing');
  });

  test('something half typed: Done asks once', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerValues(page);
    uid = await createBoard(request, `MD ${info.project.name} ${crypto.randomUUID()}`, [STAT]);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page, 'Services');
    const section = editor.locator('[data-mappings-section]');
    await section.getByRole('textbox', { name: 'When' }).fill('80%');
    await section.getByRole('textbox', { name: 'Show', exact: true }).fill('Overloaded');
    // Folded, too: it opens for the question.
    await section.getByRole('button', { name: 'Mappings', exact: true }).click();
    await expect(section.getByRole('textbox')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Done' }).click();
    await expect(section.getByRole('textbox', { name: 'When' })).toBeFocused();
    await expect(section).toContainText('Close again to drop it.');
    await axe(page, '[data-mappings-section]');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
  });

  test('a table column, from its header', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    await answerValues(page);
    uid = await createBoard(request, `MT ${info.project.name} ${crypto.randomUUID()}`, [TABLE]);
    await page.goto(boardUrl(uid));
    const editor = await openEditor(page, 'Table');
    // For all columns the section says which mappings go for which.
    await expect(editor.locator('[data-mappings-section]')).toContainText(
      'Numbers and ranges are for the columns of numbers',
    );
    const grid = editor.locator('[data-panel-preview]').getByRole('grid');
    await grid.getByRole('button', { name: 'Column menu: service' }).click();
    await page.getByRole('menuitem', { name: 'Values…' }).click();
    const form = page.getByRole('dialog', { name: 'service' });
    await expect(form.getByRole('textbox', { name: 'When' })).toBeFocused();
    await form.getByRole('button', { name: /^cart/ }).click();
    await expect(form.getByRole('textbox', { name: 'Show' }).first()).toBeFocused();
    await page.keyboard.type('Basket');
    await form.getByRole('radio', { name: 'Violet' }).first().click({ force: true });
    await expect(grid.getByRole('row').filter({ hasText: 'Basket' })).toHaveCount(1);
    await axe(page, '[data-column-format]');
    await form.getByRole('button', { name: 'Done' }).click();
    await expect(form).toHaveCount(0);
    await expect(editor.getByRole('group', { name: 'Override 1: service' })).toContainText(
      'matches 1',
    );
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('by touch', async ({ page, request }, info) => {
      test.setTimeout(90_000);
      await answerValues(page);
      uid = await createBoard(request, `MP ${info.project.name} ${crypto.randomUUID()}`, [STAT]);
      await page.goto(boardUrl(uid));
      const editor = await openEditor(page, 'Services');
      const section = editor.locator('[data-mappings-section]');
      const row = section.getByRole('group').first();
      await section.scrollIntoViewIfNeeded();
      await section.getByRole('button', { name: /^0, 1 times/ }).tap();
      await expect(row.getByRole('textbox', { name: 'Show' })).toBeFocused();
      await page.keyboard.type('DOWN');
      const failing = row.locator('label', { has: page.getByRole('radio', { name: 'Failing' }) });
      await failing.tap();
      await expect(row).toHaveAccessibleName('Mapping 1, 0 shows DOWN, Failing');
      // Up, by the buttons alone.
      await row.getByRole('button', { name: 'Mapping 1 menu' }).tap();
      await page.getByRole('menuitem', { name: 'Remove' }).tap();
      await section.getByRole('button', { name: 'Undo' }).tap();
      await expect(row).toHaveAccessibleName('Mapping 1, 0 shows DOWN, Failing');
      // Its fields, the states, and the other colours with the name of the chosen one: three lines.
      const lines = await row.evaluate((el) => {
        const tops = [...el.querySelectorAll('input:not([type=radio]), label, [data-choice]')].map(
          (x) => {
            const r = x.getBoundingClientRect();
            return Math.round((r.top + r.bottom) / 2 / 12);
          },
        );
        return new Set(tops).size;
      });
      expect(lines).toBe(3);
      const small = await section.evaluate(
        (el) =>
          [...el.querySelectorAll('[data-mapping] :is(input:not([type=radio]), button, label)')]
            .map((x) => x.getBoundingClientRect())
            .filter((r) => r.height < 36 || r.width < 36).length,
      );
      expect(small).toBe(0);
      expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
        0,
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      await axe(page, '[data-mappings-section]');
    });
  });
});
