/**
 * `golden:panel-style-editor` (plan #411 §5 G1; T27 §10 S13, T05): the panel editor's Style section
 * for a stacked line on a log 10 left axis, with Width focused by Tab and an invalid `10.5` typed
 * (its field message under it), in the dark and the light theme, on a viewport tall enough that the
 * whole section is in view. Chromium only (pixel goldens,
 * T05-005), like `golden-inspector.spec.ts`.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';

const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&refresh=off`;

const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

test.describe('golden:panel-style-editor (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  // Tall enough that the whole section shows in the editor's options column (no inner scroll).
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 2000 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:panel-style-editor', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    uid = await createBoard(request, `G1 ${info.project.name} ${crypto.randomUUID()}`, [
      {
        id: 'p-1',
        title: 'Memory',
        text: 'node_memory_free_bytes',
        grid: [0, 0, 8, 10],
        vis: {
          kind: 'line',
          options: { fillOpacity: 60, stack: 'normal', lineWidth: 2 },
          axes: { left: { scale: { kind: 'log', base: 10 } } },
        },
      },
    ]);
    await page.goto(boardUrl(uid));
    await expect(panel(page, 'Memory').locator('[data-frame-ready="true"]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: 'Panel menu: Memory' }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    const style = editor.locator('[data-style-section]');
    await expect(style).toBeVisible();
    await expect(editor.locator('[data-panel-preview] [data-frame-ready="true"]')).toHaveCount(1);
    // Width by Tab from the Interpolation group, then an invalid width: the message shows.
    await style
      .getByRole('radiogroup', { name: 'Interpolation' })
      .getByRole('radio')
      .first()
      .focus();
    await page.keyboard.press('Tab');
    const width = style.getByRole('textbox', { name: 'Width', exact: true });
    await expect(width).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('10.5');
    await expect(style.getByText('Use a width from 0 to 10 in steps of 0.5.')).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await expect(width).toBeFocused();
      await expect(style).toHaveScreenshot(`panel-style-editor-${theme}.png`, {
        animations: 'disabled',
      });
    }
  });
});
