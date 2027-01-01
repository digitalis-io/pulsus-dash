/** `golden:trace-lanes` (T23-042, VIZ-033): the page of one trace in both themes, small, crowded, broken, and a step's sheet. */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

async function shown(page: Page, theme: 'dark' | 'light', n: number, more = ''): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  const id = `7ace${String(n).padStart(28, '0')}`;
  await open(page, `/t/demo/query/traceql/trace/${id}?from=now-1h&to=now&refresh=off${more}`);
  await expect(page.getByRole('application')).toBeVisible();
  // The last things to come: the usual durations and the way to the logs.
  await expect(
    page.getByRole('button', { name: 'Logs of this moment', exact: true }).first(),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(2, 2);
  await animationsDone(page);
}

for (const theme of ['dark', 'light'] as const) {
  test(`typical ${theme}`, async ({ page }) => {
    await shown(page, theme, 1);
    await expect(page.getByText('818 ms')).toBeVisible();
    await expect(page.locator('main')).toHaveScreenshot(`typical-${theme}.png`);
  });
  test(`rows ${theme}`, async ({ page }) => {
    await shown(page, theme, 9);
    await expect(page.locator('main')).toHaveScreenshot(`rows-${theme}.png`);
  });
  test(`crowded ${theme}`, async ({ page }) => {
    test.setTimeout(90_000);
    await shown(page, theme, 2);
    await expect(page.locator('main')).toHaveScreenshot(`crowded-${theme}.png`);
  });
}

test('broken', async ({ page }) => {
  await shown(page, 'dark', 4);
  await expect(page.locator('main')).toHaveScreenshot('broken-dark.png');
});

test('a large trace of one service', async ({ page }) => {
  test.setTimeout(90_000);
  await shown(page, 'dark', 10);
  await expect(page.locator('main')).toHaveScreenshot('rows-large-dark.png');
});

test('closer', async ({ page }) => {
  await shown(page, 'light', 1, '&view=400000-1200000');
  await expect(page.getByText('818 ms')).toBeVisible();
  await expect(page.locator('main')).toHaveScreenshot('closer-light.png');
});

test('a step', async ({ page }) => {
  await shown(page, 'dark', 1, '&step=4ad91ee0fec74f83');
  await expect(page.getByText('pool.waiting')).toBeVisible();
  await expect(page.locator('main')).toHaveScreenshot('step-dark.png');
});
