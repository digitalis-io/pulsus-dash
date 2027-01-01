/**
 * `e2e:kit-layers` (T08 §4.7): what lies over what. The strip of a section that stays in sight is over all that scrolls under
 * it, and the suggestions of a query are over every section, strip and neighbour. By `elementFromPoint`. Stub.
 */
import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.ts';

test('no part of a panel is drawn over the strip of its section', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 420 });
  await open(page, '/t/demo/board/b-1');
  await expect(page.locator('[data-panel-legend="table"]').first()).toBeVisible();
  const over = await page.evaluate(async () => {
    const out: string[] = [];
    let stuck = 0;
    const under = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
    const end = document.documentElement.scrollHeight - window.innerHeight;
    for (let y = 0; y <= end; y += 30) {
      window.scrollTo(0, y);
      await new Promise((r) => requestAnimationFrame(r));
      for (const head of document.querySelectorAll('section[data-hue] > div:first-child')) {
        const r = head.getBoundingClientRect();
        if (Math.abs(r.top - under) > 1) continue;
        stuck += 1;
        for (let x = r.left + 4; x < r.right; x += 24) {
          const top = document.elementFromPoint(x, r.top + r.height / 2);
          if (!head.contains(top)) out.push(`${String(y)}: ${top?.outerHTML.slice(0, 80) ?? ''}`);
        }
      }
    }
    return { out, stuck };
  });
  expect(over.stuck).toBeGreaterThan(3);
  expect(over.out).toEqual([]);
});

/** The points of the open suggestions, and of the words beside them, where something else is on top. */
const coveredSuggestions = (page: Page): Promise<string[]> =>
  page.locator('.cm-tooltip-autocomplete').evaluate((list) => {
    const root = list.getRootNode() as ShadowRoot;
    return [list, ...list.querySelectorAll('.cm-completionInfo')].flatMap((box) => {
      const r = box.getBoundingClientRect();
      const at = [0.02, 0.25, 0.5, 0.75, 0.98];
      return at
        .flatMap((x) => at.map((y) => [r.left + r.width * x, r.top + r.height * y] as const))
        .filter(([x, y]) => x < window.innerWidth && y < window.innerHeight)
        .filter(([x, y]) => {
          const top = root.elementFromPoint(x, y);
          return top === null || !list.contains(top);
        })
        .map(([x, y]) => `${String(Math.round(x))}, ${String(Math.round(y))}`);
    });
  });

for (const height of [900, 420]) {
  test(`the suggestions of a rule's query lie over all of it in ${String(height)} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height });
    await open(page, '/t/demo/alerts/rules/new');
    const query = page.getByRole('textbox', { name: 'Query A' });
    await query.click();
    await page.keyboard.type('sum(h', { delay: 40 });
    await expect(page.locator('.cm-completionInfo')).toBeVisible();
    await page.waitForTimeout(300);
    expect(await coveredSuggestions(page)).toEqual([]);
    const box = await page.locator('.cm-tooltip-autocomplete').boundingBox();
    const line = await query.boundingBox();
    // At the line that is typed in, below or above it.
    const gap = Math.min(
      Math.abs((box?.y ?? 0) - ((line?.y ?? 0) + (line?.height ?? 0))),
      Math.abs((line?.y ?? 0) - ((box?.y ?? 0) + (box?.height ?? 0))),
    );
    expect(gap).toBeLessThan(24);
    await page.keyboard.press('Escape');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);
  });
}
