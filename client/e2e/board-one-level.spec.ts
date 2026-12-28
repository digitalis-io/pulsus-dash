/**
 * `e2e:board-one-level` (#811, ADR-0087): PulsusDB answers a longer request from a coarser rollup
 * level. The fake's `one_level` series is the level that a request of its length would get, so a
 * line's lowest and highest values are the levels its parts came from: one, after the load, after
 * refreshes and after a pan. On the http-mode BFF; Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { BOARDS_API, createBoard, deleteBoard } from './boardApi.ts';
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
      await expect.poll(() => label(page)).toMatch(/Min 60, max 60,/);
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

  // #888, ADR-0092: the data interval of a query, set by keyboard.
  test('data that arrives once a minute: its rate window, and one length at its step', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const run = crypto.randomUUID();
    const planned = (window: string) => `max_over_time(one_level{run="${run}"}[${window}])`;
    const sent = (window: string) =>
      fakeRequests(request, { path: '/api/v1/query_range', query: planned(window) });
    const uid = await createBoard(request, `Data interval ${run}`, [
      {
        id: 'p-1',
        title: 'Level',
        text: planned('$__rate_interval'),
        grid: [0, 0, 6, 6],
        vis: { kind: 'line' },
      },
    ]);
    try {
      await page.goto(`/t/demo/board/${uid}?from=now-1h&to=now&refresh=10s`);
      await expect(panel(page)).toHaveAttribute('data-rank', '1');
      expect((await sent('1m')).length).toBeGreaterThan(0);
      expect(await sent('4m')).toEqual([]);

      await page.getByRole('button', { name: 'Edit board' }).click();
      await page.getByRole('button', { name: 'Panel menu: Level' }).click();
      await page.getByRole('menuitem', { name: 'Edit panel' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit panel' });
      await expect(editor.locator('[data-step-now]')).toHaveText('Now one point per 15s');
      await editor.getByRole('textbox', { name: 'Data interval' }).focus();
      await page.keyboard.type('1m');
      // The save keys take the text of the field with them.
      await page.keyboard.press('ControlOrMeta+S');
      await expect(editor.getByRole('status', { name: 'Save status' })).toHaveText('Saved');
      await expect(editor.locator('[data-step-now]')).toHaveText('Now one point per 1m');
      await editor.getByRole('button', { name: 'Done' }).click();
      await expect(editor).toBeHidden();
      const saved = (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as {
        spec: { panels: { query: { dataInterval?: string } }[] };
      };
      expect(saved.spec.panels[0]?.query.dataInterval).toBe('1m');

      await page.reload();
      await expect(panel(page)).toHaveAttribute('data-rank', '1');
      await expect.poll(() => label(page)).toMatch(/Min 60, max 60,/);
      const before = (await sent('4m')).length;
      expect(before).toBeGreaterThan(0);
      await expect
        .poll(async () => (await sent('4m')).length, { timeout: 30_000 })
        .toBeGreaterThan(before);
      const all = await sent('4m');
      const lengths = new Map(
        [...new Set(all.map((r) => r.step))].map((step) => [
          step,
          new Set(all.filter((r) => r.step === step).map((r) => Number(r.end) - Number(r.start))),
        ]),
      );
      // 4 × 256 points and the pad of 12; no step under the data interval was asked for.
      expect(lengths.get('60')).toEqual(new Set([(4 * 256 - 1 + 12) * 60]));
      for (const [step, l] of lengths) {
        expect(Number(step)).toBeGreaterThanOrEqual(60);
        expect(l.size).toBe(1);
      }
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
