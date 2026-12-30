/** `golden:prom-page` (VL-030): the PromQL page before a metric and with a query, in both themes, and on a phone. */
import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.ts';

const WIN = 'from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off';
const QUERY = 'sum by (route) (rate(http_requests_total{service="checkout"}[$__rate_interval]))';

async function shown(page: Page, theme: 'dark' | 'light', q: string): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await open(page, `/t/demo/query/promql?${WIN}${q === '' ? '' : `&q=${encodeURIComponent(q)}`}`);
  await expect(page.locator('[data-waiting]')).toHaveCount(0);
  await expect(page.locator('[data-editor-host]')).toBeVisible();
  // The small charts come a moment after the rows, those in sight together.
  await expect(page.locator('[data-tray="metric"] [data-mini-line]').nth(6)).toBeAttached();
  if (q !== '') await page.locator('[data-chart-frame][data-frame-ready="true"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(2, 2);
}

for (const theme of ['dark', 'light'] as const) {
  test(`start ${theme}`, async ({ page }) => {
    await shown(page, theme, '');
    await expect(page.locator('main')).toHaveScreenshot(`start-${theme}.png`);
  });
  test(`query ${theme}`, async ({ page }) => {
    await shown(page, theme, QUERY);
    await expect(page.locator('main')).toHaveScreenshot(`query-${theme}.png`, {
      // How long the answer took.
      mask: [page.getByRole('status').filter({ hasText: /series · step/ })],
    });
  });
}

test('phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'dark', '');
  await expect(page).toHaveScreenshot('phone-dark.png');
});
