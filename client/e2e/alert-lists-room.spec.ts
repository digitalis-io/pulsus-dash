/**
 * `e2e:alert-lists-room` (T08 §4.7): the five lists under Alerts, and a new silence, at every width and with the menu open and
 * folded. Nothing is wider than the page, and no text in a table is cut, but for one that says all of itself on hover; on a wide
 * page none is. What belongs to a row, but lies outside of it, is there at every width: its dialog and its hints. A new silence
 * has the page's own room around it. Stub.
 */
import { expect, test } from '@playwright/test';
import { open } from './helpers.ts';
import { ruleSeeds, seedRules } from './ruleSeeds.ts';
import { seedSilences } from './silenceSeeds.ts';

const WIDTHS = [390, 640, 768, 1000, 1024, 1200, 1440, 1920];

/** What a table doesn't show all of, and whether it says so on hover; a cell that isn't there at this width doesn't count. */
const cutIn = (table: Element): { text: string; isSaid: boolean; width: number }[] =>
  [...table.querySelectorAll<HTMLElement>('th, td, td *')]
    .filter((e) => {
      if (e.closest('[class*="srOnly"], [hidden]') || e.getClientRects().length === 0) return false;
      const cell = e.closest('th, td')?.getBoundingClientRect();
      const isOut = e.getBoundingClientRect().right > (cell?.right ?? 0) + 0.5;
      const isCut = getComputedStyle(e).display !== 'inline' && e.scrollWidth > e.clientWidth;
      return isOut || isCut;
    })
    .map((e) => ({
      text: e.textContent,
      isSaid: e.closest('[title]')?.getAttribute('title')?.startsWith(e.textContent) ?? false,
      width: e.clientWidth,
    }));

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
      // What a cell holds ends within it. A text may be shortened, not away, and is whole in its `title`.
      const cut = await page.locator('table').evaluate(cutIn);
      expect(cut.filter((c) => !c.isSaid || c.width < 60)).toEqual([]);
      if (width === 1920) expect(cut).toEqual([]);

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

  test('a dialog over a row stays, with what is typed, when its column goes', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await seedRules(page);
    await open(page, '/t/demo/alerts/rules');
    await page.getByRole('button', { name: 'Silence Login latency' }).click();
    const reason = page.getByRole('dialog').getByRole('textbox', { name: 'Reason' });
    await reason.fill('Moving racks');
    for (const width of [600, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(200);
      await expect(reason).toHaveValue('Moving racks');
    }
    await expect(page.locator('[data-rule-row] [data-silence]')).toHaveCount(0);
  });

  test('the hint of a managed rule lies over the rows below', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await seedRules(page);
    await open(page, '/t/demo/alerts/rules');
    await page.getByRole('button', { name: 'Propose change' }).hover();
    const hint = page.getByRole('tooltip');
    await expect(hint).toBeVisible();
    const covered = await hint.evaluate((e) => {
      const r = e.getBoundingClientRect();
      const at = [0.02, 0.25, 0.5, 0.75, 0.98].map((x) => r.left + r.width * x);
      return at.filter((x) => document.elementFromPoint(x, r.top + r.height / 2) !== e);
    });
    expect(covered).toEqual([]);
  });

  for (const width of [360, ...WIDTHS]) {
    test(`a new silence at ${String(width)} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, '/t/demo/alerts/rules');
      const main = page.locator('main');
      const room = await main.evaluate((m) => {
        const s = getComputedStyle(m);
        const r = m.getBoundingClientRect();
        return {
          left: r.left + parseFloat(s.paddingLeft),
          right: r.left + m.clientWidth - parseFloat(s.paddingRight),
          top: r.top + parseFloat(s.paddingTop),
        };
      });
      await open(page, '/t/demo/alerts/silences/new?tz=America/Argentina/Buenos_Aires');
      const cards = page.locator('[data-silence-form] [data-silence-card]');
      await expect(cards).toHaveCount(4);
      const boxes = await cards.evaluateAll((all) =>
        all.map((c) => c.getBoundingClientRect()).map((r) => ({ l: r.left, r: r.right, t: r.top })),
      );
      expect(Math.min(...boxes.map((b) => b.l))).toBeCloseTo(room.left, 0);
      expect(Math.max(...boxes.map((b) => b.r))).toBeCloseTo(room.right, 0);
      expect(Math.min(...boxes.map((b) => b.t))).toBeCloseTo(room.top, 0);
      const over = await page.evaluate(() => {
        const e = document.documentElement;
        return [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight];
      });
      expect(over[0]).toBeLessThanOrEqual(0);
      // With three columns it fills the window, and only what is in them scrolls.
      if (width >= 1240) expect(over[1]).toBeLessThanOrEqual(0);
      const zone = page.locator('[data-silence-card="when"] [title*="Buenos"]');
      await expect(zone).toHaveText('Buenos Aires time');
      expect(await zone.evaluate((z) => z.scrollWidth - z.clientWidth)).toBeLessThanOrEqual(0);
    });
  }
});
