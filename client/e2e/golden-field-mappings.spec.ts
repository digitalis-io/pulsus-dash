/**
 * `golden:field-mappings` (#423; T28-005, VIZ-067): value mappings on a stat's tiles, a table, a bar gauge and a gauge, in
 * the dark and the light theme, and in greyscale, where a mapped problem still has its glyph. Chromium only (pixel
 * goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues, PANELS } from './mappedBoard.ts';

test.describe('golden:field-mappings (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:field-mappings', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerValues(page);
    uid = await createBoard(request, `G11 ${info.project.name} ${crypto.randomUUID()}`, PANELS);
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(3, {
      timeout: 15_000,
    });
    await expect(panel(page, 'Table')).toContainText('DOWN');
    await page.mouse.move(2, 2);
    for (const theme of ['dark', 'light', 'greyscale'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t === 'light' ? 'light' : 'dark';
        for (const x of document.querySelectorAll<HTMLElement>('[data-panel]'))
          x.style.filter = t === 'greyscale' ? 'grayscale(1)' : '';
      }, theme);
      await page.waitForTimeout(500);
      for (const title of ['Services', 'Table', 'Load', 'Dial'])
        await expect(panel(page, title)).toHaveScreenshot(
          `field-mappings-${title.toLowerCase()}-${theme}.png`,
        );
    }
  });
});
