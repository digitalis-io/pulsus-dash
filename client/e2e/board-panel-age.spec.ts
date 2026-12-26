/**
 * `e2e:board-panel-age` (#865, T22-003): over 30 days, with an answer that ends 8 h before now as PulsusDB's do, the
 * panels that show a last value say how old it is, on a small tile (its step is 3 h) and a phone too; a mean and a line don't. On the
 * http-mode BFF; Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const H = 3_600_000;

interface Frames {
  frames: { timestamps: number[]; values: unknown[] }[];
}

/** Every range answer without its last `ms`. */
async function endEarly(page: Page, ms: number): Promise<void> {
  await page.route('**/api/dash/v1/query/promql/range*', async (route) => {
    const r = await route.fetch({
      headers: { ...route.request().headers(), accept: 'application/json' },
    });
    const body = (await r.json()) as Frames;
    for (const f of body.frames) {
      const n = f.timestamps.filter((t) => t <= Date.now() - ms).length;
      f.timestamps.length = n;
      f.values.length = n;
    }
    await route.fulfill({ response: r, json: body });
  });
}

const panel = (page: Page, title: string) =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

test.describe('e2e:board-panel-age (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only');
  });

  test('the panels of a last value say how old it is', async ({ page, request }) => {
    const text = `one_level{run="${crypto.randomUUID()}"}`;
    const kinds = ['stat', 'gauge', 'pie', 'bargauge', 'table'];
    const uid = await createBoard(request, `Age ${crypto.randomUUID()}`, [
      ...kinds.map((kind, i) => ({
        id: `p-${String(i)}`,
        title: `Now ${kind}`,
        text,
        grid: [(i % 4) * 3, Math.floor(i / 4) * 5, i === 0 ? 2 : 3, 5] as [
          number,
          number,
          number,
          number,
        ],
        vis: { kind },
      })),
      { id: 'p-8', title: 'Mean', text, grid: [3, 5, 3, 5], vis: { kind: 'stat', options: { reducer: 'mean' } } }, // prettier-ignore
      { id: 'p-7', title: 'Wide', text, grid: [0, 10, 12, 5], vis: { kind: 'stat' } },
      { id: 'p-9', title: 'Line', text, grid: [6, 5, 3, 5], vis: { kind: 'line' } },
    ]);
    try {
      await endEarly(page, 8 * H);
      await page.goto(`/t/demo/board/${uid}?from=now-30d&to=now&refresh=off&tz=UTC`);
      for (const kind of kinds) {
        const note = panel(page, `Now ${kind}`).locator('[data-age-note]');
        await note.scrollIntoViewIfNeeded();
        await expect(note).toHaveText(/^(8|9|1[0-2]) h behind$/);
        await expect(note).toHaveAttribute(
          'title',
          /^Newest value: .+ UTC \(\d+ h before the end of the time range\)$/,
        );
      }
      for (const title of ['Mean', 'Line']) {
        const p = panel(page, title);
        await p.scrollIntoViewIfNeeded();
        await expect(p).toHaveAttribute('data-panel-state', 'frame');
        await expect(p.locator('[data-age-note]')).toHaveCount(0);
      }
      for (const [width, title] of [
        [1440, 'Now stat'],
        [1024, 'Now stat'],
        [390, 'Wide'],
      ] as const) {
        await page.setViewportSize({ width, height: 844 });
        const p = panel(page, title);
        await p.scrollIntoViewIfNeeded();
        await expect(p.locator('[data-age-note]')).toBeVisible();
        const [box, note] = [
          await p.boundingBox(),
          await p.locator('[data-age-note]').boundingBox(),
        ];
        if (box === null || note === null) throw new Error('no box');
        expect(note.x + note.width, String(width)).toBeLessThanOrEqual(box.x + box.width);
        // One line of the header, clear of the number.
        expect(note.height).toBeLessThan(24);
      }
      await page.unrouteAll({ behavior: 'wait' });
      await page.setViewportSize({ width: 1440, height: 844 });
      await page.goto(`/t/demo/board/${uid}?from=now-1h&to=now&refresh=off&tz=UTC`);
      await expect(panel(page, 'Now stat')).toHaveAttribute('data-panel-state', 'frame');
      await expect(page.locator('[data-age-note]')).toHaveCount(0);
    } finally {
      await deleteBoard(request, uid);
    }
  });
});
