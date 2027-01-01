/** `golden:service-map` (T23-047): the map of calls in both themes, with a box chosen, with joined boxes, and on a phone. */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

async function shown(page: Page, theme: 'dark' | 'light', more = ''): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(
    page,
    `/t/demo/query/traceql/map?from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off${more}`,
  );
  await expect(page.getByRole('group', { name: /^Map of calls/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(2, 2);
  await animationsDone(page);
}

for (const theme of ['dark', 'light'] as const) {
  test(`whole ${theme}`, async ({ page }) => {
    await shown(page, theme);
    await expect(page.locator('main')).toHaveScreenshot(`whole-${theme}.png`);
  });
  test(`a box ${theme}`, async ({ page }) => {
    await shown(page, theme, '&focus="made-up-fraud"');
    await expect(page.getByRole('link', { name: 'Its logs' })).toBeVisible();
    await expect(page.locator('main')).toHaveScreenshot(`box-${theme}.png`);
  });
}

test('joined', async ({ page }) => {
  await shown(page, 'dark', '&by=resource.k8s.pod.name');
  await expect(page.locator('main')).toHaveScreenshot('joined-dark.png');
});

test('phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await shown(page, 'light');
  await expect(page).toHaveScreenshot('phone-light.png');
});
