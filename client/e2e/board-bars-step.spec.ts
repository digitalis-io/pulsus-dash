/**
 * `e2e:board-bars-step` (#849, T02 §4.4, T07 §4.3): a bars panel asks for one step, first and on a refresh.
 * With a window that grows with the step it is of at least 4 px of the plot, a bar a step; a gauge has a
 * line's steps, and the chart says how many each bar is the highest of. Either way the bars and the axis have
 * the series' one value. The fake's `one_level` series has the same value at every step of a request. On the
 * http-mode BFF; Chromium only.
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

  for (const [range, shown, seconds, grows] of [
    ['1h', '60', 3_600] as const,
    ['24h', '720', 86_400] as const,
    ['7d', '7.2k', 604_800] as const,
  ].flatMap((r) => [[...r, true] as const, [...r, false] as const])) {
    test(`${range}: bars of ${grows ? 'a growing window' : 'a gauge'} at the series' value`, async ({
      page,
      request,
    }) => {
      const run = crypto.randomUUID();
      const query = grows
        ? `max_over_time(one_level{run="${run}"}[$__interval])`
        : `one_level{run="${run}"}`;
      const steps = async (): Promise<string[]> =>
        (await fakeRequests(request, {})).filter((r) => r.query.includes(run)).map((r) => r.step);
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
        const note = panel(page).locator('[data-bars-note]');
        if (grows) {
          expect(px, 'CSS px of plot per step').toBeGreaterThanOrEqual(4);
          expect(px).toBeLessThan(20);
          await expect(note).toHaveCount(0);
        } else {
          expect(px, 'as a line').toBeLessThan(4);
          await expect(note).toHaveCount(px < 2 ? 1 : 0);
          if (px < 2) {
            await expect(note).toHaveAttribute('title', /^Each bar is the highest of \d+ steps$/);
            // In the header, clear of the bars.
            await expect(panel(page).locator('[data-panel-titles] [data-bars-note]')).toHaveCount(
              1,
            );
          }
        }
        await expect(host.locator('canvas').first()).toHaveAttribute(
          'aria-label',
          new RegExp(`Min ${shown}, max ${shown},`),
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

  // #855: steps of 2 h on half a board, where a unit of time was 3 h.
  test('a drag over one bar selects that bar, whole', async ({ page, request }) => {
    const query = `max_over_time(one_level{run="${crypto.randomUUID()}"}[$__interval])`;
    const uid = await createBoard(request, `Drag ${crypto.randomUUID()}`, [
      { id: 'p-1', title: 'Level', text: query, grid: [0, 0, 5, 6], vis: { kind: 'bars' } },
    ]);
    try {
      const [from, to] = [Date.UTC(2026, 10, 12), Date.UTC(2026, 10, 19)];
      const iso = (ms: number): string => new Date(ms).toISOString();
      await page.goto(`/t/demo/board/${uid}?from=${iso(from)}&to=${iso(to)}&refresh=off`);
      const host = panel(page).locator('[data-chart-frame][data-frame-ready="true"]');
      await expect(host).toBeVisible();
      const step = Number(
        (await fakeRequests(request, {})).findLast((r) => r.query.includes(query.slice(14, 60)))
          ?.step,
      );
      expect(step).toBe(7_200);
      const [x = 0, y = 0, w = 0, h = 0] = ((await host.getAttribute('data-plot')) ?? '').split(',').map(Number); // prettier-ignore
      const box = await host.boundingBox();
      if (box === null) throw new Error('no chart');
      const bar = from + 31 * step * 1_000;
      const at = (ms: number): number => box.x + x + ((ms - from) / (to - from)) * w;
      await page.mouse.move(at(bar), box.y + y + h / 2);
      await page.mouse.down({ button: 'right' });
      await page.mouse.move(at(bar + step * 1_000), box.y + y + h / 2, { steps: 3 });
      await page.mouse.up({ button: 'right' });
      await expect.poll(() => new URL(page.url()).searchParams.get('from')).toBe(iso(bar));
      expect(new URL(page.url()).searchParams.get('to')).toBe(iso(bar + step * 1_000));
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
