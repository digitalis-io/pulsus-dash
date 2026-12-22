/**
 * `e2e:board-one-level` (#811, ADR-0087): PulsusDB answers a longer request from a coarser rollup
 * level. The fake's `one_level` series is the level that a request of its length would get, so a
 * line's lowest and highest values are the levels its parts came from: one, after the load, after
 * refreshes and after a pan. On the http-mode BFF; Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

const panel = (page: Page) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: 'Level', exact: true }) });

const label = async (page: Page): Promise<string> =>
  (await panel(page).locator('canvas').first().getAttribute('aria-label')) ?? '';

test.describe('e2e:board-one-level (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only (#811)');
  });

  test('a 24 h line has one level after the load, two refreshes and a pan', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const query = `one_level{run="${crypto.randomUUID()}"}`;
    /** The requests at the view's step that have been answered. */
    const answered = async (): Promise<number> =>
      (await fakeRequests(request, { query, step: '60', state: 'completed' })).length;
    const uid = await createBoard(request, `One level ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Level', text: query, grid: [0, 0, 6, 6], vis: { kind: 'line' } },
    ]);
    const oneLevel = async (): Promise<void> => {
      await expect.poll(() => label(page)).toMatch(/min 60\b.*max 60\b/);
    };
    try {
      await page.goto(`/t/demo/board/${uid}?from=now-24h&to=now&refresh=10s`);
      await expect(panel(page)).toHaveAttribute('data-store', 'held');
      await expect(panel(page)).toHaveAttribute('data-rank', '1');
      await oneLevel();
      for (let i = 0; i < 2; i++) {
        const before = await answered();
        await expect.poll(answered, { timeout: 30_000 }).toBeGreaterThan(before);
        await page.waitForTimeout(500);
        await oneLevel();
      }
      await page.keyboard.press('BracketLeft');
      await expect(panel(page)).toHaveAttribute('data-rank', '1');
      await page.waitForTimeout(1_000);
      await oneLevel();
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
