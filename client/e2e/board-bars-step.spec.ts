/**
 * `e2e:board-bars-step` (#849, T02 §4.4, T07 §4.3): a bars panel asks for at most one step per 4 px of
 * its plot, first and on a refresh, so every bar is one step's value: the chart has no note that steps
 * were merged, and a click and the axis have the series' one value. The fake's `one_level` series has the same
 * value at every step of a request. On the http-mode BFF; Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { fakeRequests } from './fake.ts';

const panel = (page: Page) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: 'Level', exact: true }) });

/** How far down the plot (a share of its height) the first bar pixel is, at x (a share of its width). */
const barTop = (page: Page, at: number): Promise<number | null> =>
  panel(page)
    .locator('[data-chart-frame]')
    .evaluate((host, share) => {
      const [x = 0, y = 0, w = 0, h = 0] = (host.getAttribute('data-plot') ?? '').split(',').map(Number); // prettier-ignore
      const canvas = host.querySelector('canvas');
      const ctx = canvas?.getContext('2d');
      if (canvas === null || ctx === null || ctx === undefined || h === 0) return null;
      const k = canvas.width / canvas.getBoundingClientRect().width;
      const px = ctx.getImageData(Math.round((x + share * w) * k), Math.round(y * k), 12, Math.round(h * k)); // prettier-ignore
      // A bar is saturated; the ground, the guides and the text are nearly grey.
      for (let i = 0; i < px.data.length; i += 4) {
        const c = [px.data[i] ?? 0, px.data[i + 1] ?? 0, px.data[i + 2] ?? 0];
        if (Math.max(...c) - Math.min(...c) > 60) return Math.floor(i / 4 / px.width) / px.height;
      }
      return 1;
    }, at);

test.describe('e2e:board-bars-step (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only (#849)');
  });

  for (const [range, level, seconds] of [
    ['1h', 60, 3_600],
    ['24h', 720, 86_400],
    ['7d', 7200, 604_800],
  ] as const) {
    test(`${range}: a bar a step, at the series' value`, async ({ page, request }) => {
      const query = `one_level{run="${crypto.randomUUID()}"}`;
      const steps = async (): Promise<string[]> =>
        (await fakeRequests(request, { query })).map((r) => r.step);
      const uid = await createBoard(request, `Bars ${crypto.randomUUID()}`, [
        { id: 'p-1', title: 'Level', text: query, grid: [0, 0, 6, 6], vis: { kind: 'bars' } },
      ]);
      try {
        await page.goto(`/t/demo/board/${uid}?from=now-${range}&to=now&refresh=10s`);
        const host = panel(page).locator('[data-chart-frame][data-frame-ready="true"]');
        await expect(host).toBeVisible();
        await expect
          .poll(async () => (await steps()).length, { timeout: 30_000 })
          .toBeGreaterThan(1);
        const asked = new Set(await steps());
        expect(asked.size, 'one step, first and on a refresh').toBe(1);
        const width = Number(((await host.getAttribute('data-plot')) ?? '').split(',')[2]);
        const px = (width * Number([...asked][0])) / seconds;
        expect(px, 'CSS px of plot per step').toBeGreaterThanOrEqual(4);
        expect(px).toBeLessThan(20);
        await expect(panel(page).locator('[data-bars-note]')).toHaveCount(0);
        await expect(host.locator('canvas').first()).toHaveAttribute(
          'aria-label',
          new RegExp(`Min ${level.toLocaleString('en-GB')}, max ${level.toLocaleString('en-GB')},`),
        );
        // The axis ends just above the value: the bars reach most of the plot, all as high.
        const tops = await Promise.all([0.2, 0.4, 0.6, 0.8].map((x) => barTop(page, x)));
        expect(Math.max(...tops.map((t) => t ?? 1)), String(tops)).toBeLessThan(0.55);
        expect(new Set(tops.map((t) => Math.round((t ?? 1) * 50))).size).toBe(1);
      } finally {
        await deleteBoard(request, uid);
      }
    });
  }
});
