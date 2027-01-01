/** `golden:alert-pages` (VL-030, T08 §4.7): the history, the contact points and the routing, in both themes. */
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
}
