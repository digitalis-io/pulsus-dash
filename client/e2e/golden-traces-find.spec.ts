/** `golden:traces-find` (SRF-040, SRF-084): the page that finds traces in both themes, with a selection, the box of a condition, two steps, a phone. */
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
  await expect(page.locator('[data-find-query] .cm-content')).toBeVisible();
  // The day before comes last.
  if (!more.includes('q=')) await expect(page.getByText('As usual')).toBeVisible();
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
  test(`the box ${theme}`, async ({ page }) => {
    await shown(page, theme);
    await page.getByRole('button', { name: 'Add a condition' }).click();
    const box = page.getByRole('dialog');
    await box.getByRole('button', { name: 'service.name', exact: true }).click();
    await expect(box.getByRole('button', { name: /^made-up-fraud, .* inside$/ })).toBeVisible();
    await ready(page);
    await expect(page.locator('[data-condition-box]')).toHaveScreenshot(`box-${theme}.png`);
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

test('a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'light');
  await ready(page);
  await expect(page.locator('main')).toHaveScreenshot('phone-light.png');
});
