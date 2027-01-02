/** `golden:traces-find` (SRF-040, SRF-084): the page that finds traces in both themes, with a selection, two steps, a phone. */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, enc, open } from './helpers.ts';

const TIME = `from=${enc('2026-11-18T13:35:00.000Z')}&to=${enc('2026-11-18T14:35:00.000Z')}&refresh=off`;
const SEL = `&sel=${[Date.UTC(2026, 10, 18, 14, 20), Date.UTC(2026, 10, 18, 14, 35), 2 ** 31, 2 ** 33].join(',')}`;

async function shown(page: Page, theme: 'dark' | 'light', more = ''): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await open(page, `/t/demo/query/traceql?${TIME}${more}`);
  await expect(page.locator('[data-traces] [data-row]').first()).toBeVisible();
  await expect(page.locator('[data-query] .cm-content')).toBeVisible();
  // The day before comes last. On a phone the list is a sheet.
  if (!more.includes('q=') && (page.viewportSize()?.width ?? 0) >= 1000)
    await expect(page.getByText('As usual')).toBeVisible();
}

async function ready(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(2, 2);
  await animationsDone(page);
}

for (const theme of ['dark', 'light'] as const) {
  test(`with a selection ${theme}`, async ({ page }) => {
    await shown(page, theme, SEL);
    await expect(page.getByText(/^all \d+, the slowest first$/)).toBeVisible();
    await ready(page);
    await expect(page.locator('main')).toHaveScreenshot(`selection-${theme}.png`);
  });
}

test('two steps', async ({ page }) => {
  await shown(
    page,
    'dark',
    `&q=${enc('{ nestedSetParent < 0 && status = error } && { span.attempt = 1 }')}`,
  );
  await ready(page);
  await expect(page.locator('main')).toHaveScreenshot('two-steps-dark.png');
});

test('the box for a condition', async ({ page }) => {
  await shown(page, 'dark');
  await page.getByRole('button', { name: 'Add a condition' }).click();
  const box = page.getByRole('dialog', { name: 'Add a condition' });
  await expect(box).toBeVisible();
  // A press on a row that still moves with the box is tried again, each time with the list scrolled to another place.
  await animationsDone(page);
  await box.getByRole('button', { name: 'cloud.region', exact: true }).click();
  await expect(box.getByRole('button', { name: /^eu-west, / })).toBeVisible();
  await ready(page);
  await expect(box).toHaveScreenshot('condition-values-dark.png');
  await box.getByRole('button', { name: 'duration', exact: true }).click();
  await expect(box.getByRole('button', { name: 'Apply' })).toBeVisible();
  await ready(page);
  await expect(box).toHaveScreenshot('condition-duration-dark.png');
});

test('a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'light');
  await ready(page);
  // What is in sight: a picture of all of it would scroll under the header.
  await expect(page).toHaveScreenshot('phone-light.png');
});
