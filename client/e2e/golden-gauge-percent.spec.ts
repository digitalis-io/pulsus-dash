/**
 * `golden:gauge-percent` (#422; T28-003): a gauge and a bar gauge in percent, whose fields have the panel's limits, their
 * own and thresholds of their own, in the dark and the light theme. Chromium only (pixel goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';
import { DISK_PANELS, DISKS } from './percentBoard.ts';

test.describe('golden:gauge-percent (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:gauge-percent', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerValues(page, DISKS);
    const title = `GP ${info.project.name} ${crypto.randomUUID()}`;
    uid = await createBoard(request, title, DISK_PANELS);
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(2, {
      timeout: 15_000,
    });
    await page.mouse.move(2, 2);
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await page.waitForTimeout(500);
      for (const name of ['Dials', 'Bars'])
        await expect(panel(page, name)).toHaveScreenshot(
          `gauge-percent-${name.toLowerCase()}-${theme}.png`,
        );
    }
  });
});
