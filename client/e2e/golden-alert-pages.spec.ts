/**
 * `golden:alert-pages` (VL-030, T08 §4.7): the history, the contact points and the routing, and the page of one contact point
 * and of one alert, in both themes.
 */
import { expect, test } from '@playwright/test';
import { contactSeeds, seedContacts } from './contactSeeds.ts';
import { open } from './helpers.ts';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

const PAGES = [
  ['history', 'history?from=now-6h&to=now&refresh=off', '[data-event]', 10],
  ['contact-points', 'contact-points', 'tbody [data-health]', contactSeeds.length],
  ['routing', 'routing', '[data-route]', 5],
] as const;

for (const theme of ['dark', 'light'] as const) {
  for (const [name, url, item, count] of PAGES) {
    test(`${name} ${theme}`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t);
      }, theme);
      await seedContacts(page);
      await open(page, `/t/demo/alerts/${url}`);
      await expect(page.locator(item)).toHaveCount(count);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.mouse.move(2, 2);
      await expect(page.locator('main')).toHaveScreenshot(`${name}-${theme}.png`);
    });
  }

  test(`one contact point ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t);
    }, theme);
    await seedContacts(page);
    await open(page, '/t/demo/alerts/contact-points/payments');
    await page.getByRole('button', { name: 'Slack', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Replace/ })).toHaveCount(1);
    await expect(page.getByText(/^Last hour: 12 sent/)).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.mouse.move(2, 2);
    await expect(page.locator('main')).toHaveScreenshot(`contact-point-${theme}.png`);
  });

  test(`one alert ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t);
    }, theme);
    await open(page, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
    await page.locator('[data-event] a').nth(1).click();
    await expect(page.locator('[data-frame-ready="true"]')).toHaveCount(1);
    await expect(page.getByText('No notification yet.')).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.mouse.move(2, 2);
    await expect(page.locator('main')).toHaveScreenshot(`alert-${theme}.png`);
  });
}
