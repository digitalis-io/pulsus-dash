/** `golden:prom-page` (VL-030): the PromQL page before a metric and with a query, in both themes, and on a phone. */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

const WIN = 'from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off';
const QUERY = 'sum by (route) (rate(http_requests_total{service="checkout"}[$__rate_interval]))';

async function shown(page: Page, theme: 'dark' | 'light', q: string, more = ''): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await open(
    page,
    `/t/demo/query/promql?${WIN}${q === '' ? '' : `&q=${encodeURIComponent(q)}`}${more}`,
  );
  // What is below the end of a list is read when somebody gets there.
  const waits = () =>
    page.locator('[data-waiting]').evaluateAll(
      (all) =>
        all.filter((x) => {
          const end = x.closest('[data-scroll-fade]')?.getBoundingClientRect().bottom ?? Infinity;
          return x.getBoundingClientRect().top < end;
        }).length,
    );
  await expect.poll(waits).toBe(0);
  await expect(page.locator('[data-editor-host]')).toBeVisible();
  // The small charts come a moment after the rows, those in sight together.
  if (q === '') await expect(page.locator('main ul [data-mini-line]').nth(3)).toBeAttached();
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

for (const theme of ['dark', 'light'] as const)
  test(`folded ${theme}`, async ({ page }) => {
    await shown(page, theme, QUERY);
    await page.keyboard.press('\\');
    await expect(page.locator('[data-tray][data-collapsed]')).toHaveCount(3);
    await expect(page.locator('main')).toHaveScreenshot(`folded-${theme}.png`, {
      mask: [page.getByRole('status').filter({ hasText: /series · step/ })],
    });
  });

const SEVERAL =
  '&q=max(http_requests_in_flight)&q=min(payments_pool_waiting)&q=up&hide=D&cmp=1d&line=40';
for (const theme of ['dark', 'light'] as const)
  test(`several queries, a day earlier and a limit ${theme}`, async ({ page }) => {
    await shown(page, theme, `sum by (service) (http_requests_in_flight)`, SEVERAL);
    await expect(page.locator('main')).toHaveScreenshot(`several-${theme}.png`, {
      mask: [page.getByRole('status').filter({ hasText: /series · step/ })],
    });
  });

const STEPS =
  'topk(5, sum by (version) (rate(checkout_orders_total[5m]) * 60 * on (service) group_left (version) max by (service, version) (app_build_info))) > 0.1';
for (const theme of ['dark', 'light'] as const)
  test(`functions of a query ${theme}`, async ({ page }) => {
    await shown(page, theme, STEPS);
    await expect(page.locator('[data-steps]').getByText(/^\d+ of \d+$/)).toBeVisible();
    await page.locator('[data-functions-open]').click();
    await expect(page.getByRole('dialog', { name: 'Functions' })).toBeVisible();
    await animationsDone(page);
    await expect(page.getByRole('dialog', { name: 'Functions' })).toHaveScreenshot(
      `functions-${theme}.png`,
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Functions' })).toHaveCount(0);
    await page.mouse.move(2, 2);
    await expect(page.locator('section[data-query]')).toHaveScreenshot(`steps-${theme}.png`);
  });

test('phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'dark', '');
  await expect(page).toHaveScreenshot('phone-dark.png');
});

for (const theme of ['dark', 'light'] as const)
  test(`more series than are shown ${theme}`, async ({ page }) => {
    await shown(page, theme, 'stub_wide');
    await expect(page.locator('[data-prom-result]')).toHaveScreenshot(`top-${theme}.png`, {
      mask: [page.getByRole('status').filter({ hasText: /series · step/ })],
    });
  });

test('more series than are shown, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'dark', 'stub_wide');
  await expect(page).toHaveScreenshot('top-phone-dark.png');
});
