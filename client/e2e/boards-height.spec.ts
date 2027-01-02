/** `e2e:boards-height` (IA-021): the line under the boards in the menu, by pointer and by keys, on the stub. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  AREAS,
  dragOver,
  dragTo,
  flat,
  item,
  menu,
  openTree,
  rowOf,
  seedTree,
  tree,
} from './boardTreeKit.ts';
import { open } from './helpers.ts';

const edge = (page: Page): Locator => page.getByRole('separator', { name: 'Height of the boards' });
const area = (page: Page): Locator => menu(page).locator('[data-tree-area]');
const link = (page: Page, name: string): Locator => menu(page).getByRole('link', { name });
const box = async (l: Locator) => {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not drawn');
  return b;
};
/** In whole px, as the edge says it: the usual height may have a part of one. */
const heightOf = async (page: Page): Promise<number> => Math.round((await box(area(page))).height);
/** At the foot of the menu, whatever is above. */
async function footInView(page: Page): Promise<void> {
  await expect(link(page, 'Admin')).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Data source: demo')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeInViewport({ ratio: 1 });
}
async function pull(page: Page, by: number): Promise<void> {
  const b = await box(edge(page));
  await page.mouse.move(b.x + 60, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 60, b.y + b.height / 2 + by, { steps: 6 });
}

test.describe('e2e:boards-height', () => {
  test.beforeEach(async ({ page }) => {
    await seedTree(page, flat(60));
  });

  test('dragged down the boards get the room, the rest scrolls, and it is there after a reload', async ({
    page,
  }) => {
    await openTree(page, '/t/demo/boards');
    const usual = await heightOf(page);
    await pull(page, 120);
    await page.mouse.up();
    await expect.poll(() => heightOf(page)).toBe(usual + 120);
    await expect(edge(page)).toHaveAttribute('aria-valuenow', String(usual + 120));
    await footInView(page);
    await page.reload();
    await tree(page).waitFor();
    expect(await heightOf(page)).toBe(usual + 120);

    // As far as it goes: the map and some of Query stay, and the last entry can be scrolled to.
    await pull(page, 900);
    await page.mouse.up();
    await footInView(page);
    for (const name of ['Service map', 'PromQL metrics'])
      await expect(link(page, name)).toBeInViewport({ ratio: 1 });
    const top = (await box(area(page))).y;
    await link(page, 'Contact points').scrollIntoViewIfNeeded();
    await expect(link(page, 'Contact points')).toBeInViewport({ ratio: 1 });
    expect((await box(area(page))).y).toBe(top);

    await edge(page).dblclick();
    await expect.poll(() => heightOf(page)).toBe(usual);
    await page.reload();
    await tree(page).waitFor();
    expect(await heightOf(page)).toBe(usual);
  });

  test('the keys of the edge, and a drag that is given up', async ({ page }) => {
    await openTree(page, '/t/demo/boards');
    const usual = await heightOf(page);
    await edge(page).focus();
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => heightOf(page)).toBe(usual + 8);
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(() => heightOf(page)).toBe(usual + 40);
    await page.keyboard.press('Home');
    await expect.poll(() => heightOf(page)).toBe(84);
    await page.keyboard.press('End');
    const most = Number(await edge(page).getAttribute('aria-valuemax'));
    await expect.poll(() => heightOf(page)).toBe(most);
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => heightOf(page)).toBe(most - 8);
    await pull(page, -100);
    await expect.poll(() => heightOf(page)).toBe(most - 108);
    await edge(page).dispatchEvent('pointercancel');
    await expect.poll(() => heightOf(page)).toBe(most - 8);
    await page.mouse.up();
    await edge(page).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => heightOf(page)).toBe(usual);
    await page.keyboard.press('Tab');
    await expect(link(page, 'Service map')).toBeFocused();
  });

  test('a lower window hides neither part, and the height comes back with a higher one', async ({
    page,
  }) => {
    await openTree(page, '/t/demo/boards');
    await edge(page).focus();
    await page.keyboard.press('End');
    const most = await heightOf(page);
    for (const height of [640, 480]) {
      await page.setViewportSize({ width: 1440, height });
      await expect.poll(() => heightOf(page)).toBeLessThan(most);
      expect(await heightOf(page)).toBeGreaterThanOrEqual(84);
      await expect(link(page, 'Service map')).toBeInViewport({ ratio: 1 });
      await footInView(page);
      // What it says is what is drawn.
      await expect(edge(page)).toHaveAttribute('aria-valuenow', String(await heightOf(page)));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => heightOf(page)).toBe(most);
  });

  test('taken while the menu is scrolled as a whole, the line stays under the pointer', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await openTree(page, '/t/demo/boards');
    const scrolled = await menu(page)
      .locator('[data-sidebar-groups]')
      .evaluate((e) => {
        e.scrollTop = 20;
        return e.scrollTop;
      });
    expect(scrolled).toBe(20);
    const from = (await box(edge(page))).y;
    for (const by of [26, 60]) {
      if (by === 26) await pull(page, by);
      else await page.mouse.move((await box(edge(page))).x + 60, from + 3 + by);
      await expect
        .poll(async () => Math.abs((await box(edge(page))).y - from - by))
        .toBeLessThan(1.1);
    }
    await page.mouse.up();
    expect(Math.abs((await box(edge(page))).y - from - 60)).toBeLessThan(1.1);
  });

  test('a window with no room to move it has no line', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 400 });
    await openTree(page, '/t/demo/boards');
    await expect(edge(page)).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 600 });
    await expect(edge(page)).toBeVisible();
  });

  test('the edge takes no press from the last row or from the entry below it', async ({ page }) => {
    await openTree(page, '/t/demo/boards');
    for (const own of [false, true]) {
      if (own) {
        await edge(page).focus();
        await page.keyboard.press('End');
        // Scrolled, entries go under the gap's lower side, not under the edge.
        await link(page, 'Rules').scrollIntoViewIfNeeded();
      }
      const at = await page.evaluate(() => {
        const of = (q: string) => document.querySelector(q)?.getBoundingClientRect();
        const tree = of('aside [data-tree-area]');
        const rest = of('aside [data-sidebar-rest]');
        if (tree === undefined || rest === undefined) throw new Error('no menu');
        const what = (y: number) =>
          document.elementFromPoint(tree.left + 60, y)?.getAttribute('role') ?? '';
        return [tree.bottom - 1, tree.bottom + 1, rest.top - 1, rest.top + 1].map(
          (y) => what(y) === 'separator',
        );
      });
      expect(at).toEqual([false, true, true, false]);
    }
    await menu(page).getByRole('button', { name: 'List of boards' }).click();
    await expect(edge(page)).toHaveCount(0);
  });

  test('the current entry is marked where it is drawn, and never over the boards', async ({
    page,
  }) => {
    await openTree(page, '/t/demo/query/promql');
    await edge(page).focus();
    await page.keyboard.press('End');
    const nav = menu(page);
    await expect(nav).toHaveAttribute('data-indicator');
    await page.locator('[data-sidebar-rest]').evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await expect(nav).not.toHaveAttribute('data-indicator');
    await page.locator('[data-sidebar-rest]').evaluate((e) => {
      e.scrollTop = 0;
    });
    await expect(nav).toHaveAttribute('data-indicator');
  });

  test('not in the collapsed menu nor on a phone, whose boards have the usual height', async ({
    page,
  }) => {
    await openTree(page, '/t/demo/boards');
    await edge(page).focus();
    await page.keyboard.press('Home');
    await expect.poll(() => heightOf(page)).toBe(84);
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(edge(page)).toHaveCount(0);
    await menu(page).getByRole('button', { name: 'Boards', exact: true }).click();
    const beside = page.getByRole('dialog', { name: 'Boards', exact: true });
    await beside.getByRole('tree').waitFor();
    expect((await box(beside.locator('[data-tree-area]'))).height).toBeGreaterThan(200);
    await expect(edge(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Expand sidebar' }).click();
    await expect.poll(() => heightOf(page)).toBe(84);

    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, '/t/demo/boards');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await tree(page).waitFor();
    await expect(edge(page)).toHaveCount(0);
    expect(await heightOf(page)).toBeGreaterThan(84);
  });
});

test('e2e:boards-height a row is dragged into a folder, and the list scrolls for it', async ({
  page,
}) => {
  const seed = flat(60);
  await seedTree(page, { folders: [['f-1', 'Archive']], boards: seed.boards });
  await openTree(page, '/t/demo/boards');
  await edge(page).focus();
  await page.keyboard.press('End');
  await dragTo(page, 'Board 003', rowOf(page, 'Archive'));
  await expect(page.getByText(/Moved/).first()).toBeVisible();
  await rowOf(page, 'Board 005').hover();
  await page.mouse.down();
  await dragOver(page, rowOf(page, 'Board 007'));
  const b = await box(area(page));
  await page.mouse.move(b.x + 60, b.y + b.height - 40, { steps: 4 });
  await expect.poll(() => area(page).evaluate((e) => e.scrollTop)).toBeGreaterThan(30);
  await page.mouse.up();
  await expect(item(page, 'Archive')).toBeVisible();
});

test('e2e:boards-height Personal opened and closed leaves the height and the line where they are', async ({
  page,
}) => {
  await seedTree(page, AREAS);
  await openTree(page, '/t/demo/boards');
  await edge(page).focus();
  for (const key of ['End', 'Home']) {
    await page.keyboard.press(key);
    await expect
      .poll(() => heightOf(page))
      .toBe(
        Number(await edge(page).getAttribute(key === 'End' ? 'aria-valuemax' : 'aria-valuemin')),
      );
    const before = [await heightOf(page), (await box(edge(page))).y];
    const personal = item(page, 'Personal');
    const was = await personal.getAttribute('aria-expanded');
    for (const now of [was === 'true' ? 'false' : 'true', was]) {
      // In the list, or its copy at the lower edge while it is below.
      await menu(page).getByText('Personal', { exact: true }).last().click();
      await expect(personal).toHaveAttribute('aria-expanded', now ?? '');
      await page.waitForTimeout(400);
      expect([await heightOf(page), (await box(edge(page))).y]).toEqual(before);
      await page.screenshot({
        path: `test-results/personal-${key}-${String(now)}.png`,
        clip: { x: 0, y: 0, width: 260, height: 900 },
      });
    }
    await edge(page).focus();
  }
});
