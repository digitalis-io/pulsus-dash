/**
 * `golden:bargauge-by-value` (#422 part E; T28-004, T30-002): bars in the colour of their value on their scale, in each mode,
 * beside a colour of its own, a scale of its own and a state, in the dark and the light theme. Chromium only (pixel
 * goldens, T05-005).
 */
import { expect, test } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { QUEUE_PANELS, QUEUES } from './byValueBoard.ts';
import { boardUrl, panel } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';

test.describe('golden:bargauge-by-value (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 1000 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('golden:bargauge-by-value', async ({ page, request }, info) => {
    test.setTimeout(120_000);
    await answerValues(page, QUEUES);
    const title = `GV ${info.project.name} ${crypto.randomUUID()}`;
    uid = await createBoard(request, title, QUEUE_PANELS);
    await page.goto(boardUrl(uid));
    await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(4, {
      timeout: 15_000,
    });
    await page.mouse.move(2, 2);
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      await page.waitForTimeout(500);
      for (const name of ['Basic', 'Gradient', 'Segments', 'Mixed'])
        await expect(panel(page, name)).toHaveScreenshot(
          `bargauge-by-value-${name.toLowerCase()}-${theme}.png`,
        );
    }
  });
});
