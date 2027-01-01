/**
 * `e2e:alert-lists-room` (T08 §4.7): the five lists under Alerts at every width. Nothing is wider than the page, and no
 * cell or head of the rules is cut, but for a title that ends in "…". Stub.
 */
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';
import { ruleSeeds, seedRules } from './ruleSeeds.ts';
import { seedSilences } from './silenceSeeds.ts';

const WIDTHS = [390, 640, 768, 1000, 1024, 1200, 1440, 1920];

/** What is in cells of a table that don't show all of it; one that isn't there at this width doesn't count. */
const cutIn = (table: Element): (string | null)[] =>
  [...table.querySelectorAll<HTMLElement>('th, td')]
    .filter((c) => getComputedStyle(c).display !== 'none')
    .filter((c) => c.scrollWidth > c.clientWidth || c.clientWidth === 0)
    .map((c) => c.textContent);

test.describe('e2e:alert-lists-room', () => {
  for (const width of WIDTHS) {
    test(`${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await seedRules(page);
      await seedSilences(page);
      const wider = () =>
        page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );

      await open(page, '/t/demo/alerts/rules');
      await expect(page.locator('[data-rule-row]')).toHaveCount(ruleSeeds.length);
      expect(await wider()).toBeLessThanOrEqual(0);
      // What a cell holds ends within it. The title may be shortened, not away.
      const cut = await page.locator('table').evaluate(cutIn);
      expect(cut).toEqual([]);
      const title = await page.locator('[data-rule-row] a').first().boundingBox();
      expect(title?.width).toBeGreaterThan(90);

      await open(page, '/t/demo/alerts/silences');
      await expect(page.locator('[data-silence]')).toHaveCount(6);
      expect(await wider()).toBeLessThanOrEqual(0);
      const outside = await page.locator('[data-silence-card]').evaluateAll((cards) =>
        cards.flatMap((card) => {
          const { left, right } = card.getBoundingClientRect();
          return [...card.querySelectorAll('button, a, h3, [data-token]')]
            .filter((e) => {
              const r = e.getBoundingClientRect();
              return r.left < left || r.right > right;
            })
            .map((e) => e.textContent);
        }),
      );
      expect(outside).toEqual([]);

      await open(page, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
      await expect(page.locator('[data-event]')).toHaveCount(10);
      expect(await wider()).toBeLessThanOrEqual(0);
      const rule = await page.locator('[data-event] a').first().boundingBox();
      expect(rule?.width).toBeGreaterThan(90);

      await open(page, '/t/demo/alerts/contact-points');
      await expect(page.locator('tbody tr')).not.toHaveCount(0);
      expect(await wider()).toBeLessThanOrEqual(0);
      expect(await page.locator('table').evaluate(cutIn)).toEqual([]);

      await open(page, '/t/demo/alerts/routing');
      await expect(page.locator('[data-route]')).not.toHaveCount(0);
      expect(await wider()).toBeLessThanOrEqual(0);
    });
  }
});
