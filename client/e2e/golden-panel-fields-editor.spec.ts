/**
 * `golden:panel-fields-editor` (#565 part A; T28 §4.2, §10 F9, T05): the panel editor's Overrides
 * section on a line of three series: a pattern over two of them in bits on the right axis, a name
 * with limits that are refused, and a new card, in the dark and the light theme; then the same in
 * the narrow, one-column editor. Chromium only (pixel goldens, T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const setTheme = (page: Page, theme: string): Promise<void> =>
  page.evaluate((t) => {
    document.documentElement.dataset['theme'] = t;
  }, theme);

test.describe('golden:panel-fields-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  // Tall enough that the whole section shows in the editor's options column (no inner scroll).
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 2600 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:panel-fields-editor', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `G6 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Network',
        text: 'fields_net_bytes',
        grid: [0, 0, 8, 10],
        vis: {
          kind: 'line',
          unit: { id: 'bytes' },
          legendFormat: '{{iface}}',
          fields: {
            defaults: { decimals: 1 },
            overrides: [
              {
                match: { by: 'regex', pattern: '^rx.*' },
                set: { unit: { id: 'bits' }, decimals: 2, axisPlacement: 'right' },
              },
              {
                match: { by: 'name', name: 'tx0' },
                set: { max: 4194304, displayName: 'Sent' },
              },
            ],
          },
        },
      },
    ]);
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Network' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const section = editor.locator('[data-overrides-section]');
    await expect(section).toBeVisible();
    await expect(editor.locator('[data-panel-preview] [data-frame-ready="true"]')).toHaveCount(1);
    const card = (n: number) => section.getByRole('group', { name: `Override ${String(n)}` });
    await expect(card(1).locator('[data-match-chip]')).toHaveText('matches 2');
    await section.getByRole('button', { name: 'Add override' }).click();
    await page.keyboard.press('Escape');
    await card(2).getByRole('button', { name: 'Add property' }).click();
    await page.getByRole('menuitem', { name: 'Min', exact: true }).click();
    const min = card(2).getByRole('textbox', { name: 'Min', exact: true });
    await expect(min).toBeFocused();
    await page.keyboard.type('5e6');
    await expect(section.getByText('Min must be below Max.')).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(page, theme);
      await expect(section).toHaveScreenshot(`panel-fields-editor-${theme}.png`, {
        animations: 'disabled',
      });
    }
    await page.setViewportSize({ width: 420, height: 2600 });
    await expect(section).toHaveScreenshot('panel-fields-editor-narrow-light.png', {
      animations: 'disabled',
    });
  });
});
