/**
 * A board's saved refresh and time zone against the PulsusDB fake through the http-mode BFF (#294,
 * board spec v13): a board saved with refresh 1m and zone UTC opens refreshing every minute and
 * showing UTC times; the viewer's change of either is the session's, and a board link opens on the
 * saved values again. The window is the one the `gauge-range` transcript's samples are on.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';

const FROM = '2026-01-01T00:00:00.000Z';
const TO = '2026-01-01T01:00:00.000Z';
const PROM = '/api/dash/v1/query/promql/range';

const search = (page: Page): URLSearchParams => new URL(page.url()).searchParams;

test.describe('e2e:board-refresh-zone (fake)', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF, viewport: { width: 1440, height: 900 } });

  let uid: string | null = null;
  test.afterEach(async ({ request }) => {
    await deleteBoard(request, uid);
    uid = null;
  });

  test('e2e:board-refresh-zone', async ({ page, request }, info) => {
    test.setTimeout(90_000);
    uid = await createBoard(
      request,
      `RZ ${info.project.name} ${crypto.randomUUID()}`,
      [{ id: 'p-1', title: 'Memory', text: 'node_memory_free_bytes', grid: [0, 0, 6, 6] }],
      { time: { from: FROM, to: TO }, refresh: '1m', timeZone: 'UTC' },
    );
    await page.clock.install();
    let runs = 0;
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === PROM) runs += 1;
    });
    // A link without a time: the board opens on its saved time, refresh and zone.
    await page.goto(`/t/demo/board/${uid}`);
    await expect.poll(() => search(page).get('refresh')).toBe('1m');
    expect(search(page).get('tz')).toBe('UTC');
    await expect(page.getByRole('button', { name: 'Auto-refresh interval: 1m' })).toBeVisible();
    await expect(
      page.getByText(/^Showing 1 Jan 2026, 00:00:00 – 01:00:00 \(UTC\) 1h$/),
    ).toBeVisible();
    await expect(page.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect.poll(() => runs).toBeGreaterThan(0);
    const before = runs;
    await page.clock.runFor(61_000);
    await expect.poll(() => runs).toBeGreaterThan(before);

    // The viewer's zone is the session's: the browser's for this page, not saved.
    await page.getByRole('button', { name: /^1 Jan 2026/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Time range' });
    await dialog.getByRole('button', { name: /Time zone$/ }).click();
    await page.getByRole('option', { name: /^Browser: / }).click();
    await expect.poll(() => search(page).has('tz')).toBe(false);
    await page.reload();
    await expect.poll(() => search(page).has('tz')).toBe(false);
  });
});
