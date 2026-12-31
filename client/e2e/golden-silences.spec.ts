/** `golden:silences` (VL-030): the list, the dialog over an alert and the page with the week, in both themes. */
import { expect, test, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';
import { seedSilences } from './silenceSeeds.ts';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

async function shown(page: Page, theme: 'dark' | 'light', url: string): Promise<void> {
  await page.addInitScript((t) => {
    localStorage.setItem('pulsus-dash.theme', t);
  }, theme);
  await seedSilences(page);
  await open(page, url);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

for (const theme of ['dark', 'light'] as const) {
  test(`list ${theme}`, async ({ page }) => {
    await shown(page, theme, '/t/demo/alerts/silences');
    await expect(page.locator('[data-silence]')).toHaveCount(6);
    await page.mouse.move(2, 2);
    await expect(page.locator('main')).toHaveScreenshot(`list-${theme}.png`);
  });

  test(`form A ${theme}`, async ({ page }) => {
    await shown(page, theme, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
    await page.locator('[data-silence]').nth(1).click();
    const form = page.getByRole('dialog', { name: /^Silence: / });
    await form.getByRole('button', { name: /^Another time/ }).click();
    await expect(form.locator('[data-muted-count]')).toHaveText('1');
    await expect(form.locator('[data-stale]')).toHaveCount(0);
    await animationsDone(page);
    await page.mouse.move(2, 2);
    await expect(form).toHaveScreenshot(`form-a-${theme}.png`);
  });

  test(`form B ${theme}`, async ({ page }) => {
    await shown(page, theme, '/t/demo/alerts/silences/patch');
    await expect(page.locator('[data-muted-count]')).toHaveText('0');
    await expect(page.locator('[data-stale]')).toHaveCount(0);
    await expect(page.locator('[data-other]')).not.toHaveCount(0);
    await page.mouse.move(2, 2);
    await expect(page.locator('main')).toHaveScreenshot(`form-b-${theme}.png`);
  });
}
