/** `golden:alert-rules` (VL-030, T08 §4.7): the list of rules and its row of filters, in both themes, and the empty list. */
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';
import { ruleSeeds, seedRules } from './ruleSeeds.ts';

test.use({ contextOptions: { reducedMotion: 'reduce' } });

for (const theme of ['dark', 'light'] as const) {
  test(`list ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t);
    }, theme);
    await seedRules(page);
    await open(page, '/t/demo/alerts/rules?severity=SEV1');
    await expect(page.locator('[data-rule-row]')).toHaveCount(2);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.locator('[data-rule-row]')).toHaveCount(ruleSeeds.length);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.mouse.move(2, 2);
    await expect(page.locator('main')).toHaveScreenshot(`list-${theme}.png`);
  });
}

test('empty', async ({ page }) => {
  await open(page, '/t/demo/alerts/rules');
  await expect(page.getByText('No rules yet')).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator('main')).toHaveScreenshot('empty.png');
});
