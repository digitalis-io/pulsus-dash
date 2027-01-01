/**
 * `e2e:kit-layers` (T08 §4.7): what lies over what. The strip of a section that stays in sight is over all that scrolls under
 * it, and the suggestions of a query are over every section, strip and neighbour. By `elementFromPoint`. Stub.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { animationsDone, open } from './helpers.ts';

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

/** The suggestions are at the line that is typed in, below or above it, and within the window. */
async function expectAtLine(page: Page, query: Locator): Promise<void> {
  const box = await page.locator('.cm-tooltip-autocomplete').boundingBox();
  // Of its words: what imitates iOS makes the line itself a row higher.
  const line = await query
    .locator('.cm-line')
    .first()
    .evaluate((l) => {
      const words = document.createRange();
      words.selectNodeContents(l);
      const { top = 0, height = 0 } = words.getClientRects()[0] ?? {};
      return { y: top, height };
    });
  if (box === null) throw new Error('no suggestions');
  const gap = Math.max(box.y - (line.y + line.height), line.y - (box.y + box.height));
  expect(gap).toBeLessThan(12);
  expect(gap).toBeGreaterThan(-4);
  expect(box.x).toBeGreaterThanOrEqual(0);
}

/** What the editor knows an iPhone or an iPad by: there its tooltips have a place in the page, not in the window. */
const asOnIos = (page: Page): Promise<unknown> =>
  page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'vendor', { get: () => 'Apple Computer, Inc.' });
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });
  });

/** Where a query is typed, and how one gets there. */
const EDITORS: Readonly<Record<string, (page: Page) => Promise<Locator>>> = {
  'a rule': async (page) => {
    await open(page, '/t/demo/alerts/rules/new');
    return page.getByRole('textbox', { name: 'Query A' });
  },
  'the metrics page': async (page) => {
    await open(page, '/t/demo/query/promql');
    return page.locator('main .cm-content').first();
  },
  'the panel editor': async (page) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: 'Edit board' }).click();
    await page.getByRole('button', { name: /^Panel menu: Request rate/ }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click();
    const query = page.getByRole('dialog').getByRole('textbox', { name: 'Query' });
    await query.waitFor();
    await animationsDone(page);
    return query;
  },
};
for (const [name, go] of Object.entries(EDITORS)) {
  for (const width of [390, 1024]) {
    test(`on iOS the suggestions are at the line in ${name}, ${String(width)} px`, async ({
      page,
    }) => {
      await asOnIos(page);
      await page.setViewportSize({ width, height: 800 });
      const query = await go(page);
      await query.click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.type('sum(h', { delay: 40 });
      const list = page.locator('.cm-tooltip-autocomplete');
      await expect(list).toBeVisible();
      expect(await list.evaluate((l) => l.style.position)).toBe('absolute');
      await page.waitForTimeout(300);
      await expectAtLine(page, query);
      // It goes with the line, whatever scrolls: the page or the dialog.
      await query.evaluate((q) => {
        const host = (q.getRootNode() as ShadowRoot).host;
        for (let up = host.parentElement; up !== null; up = up.parentElement) {
          if (up.scrollHeight > up.clientHeight + 40) up.scrollTop += 40;
        }
      });
      await page.waitForTimeout(300);
      await expectAtLine(page, query);
      expect(await coveredSuggestions(page)).toEqual([]);
    });
  }
}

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
    await expectAtLine(page, query);
    await page.keyboard.press('Escape');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);
  });
}
