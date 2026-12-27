/**
 * `e2e:area-rows` (#879, IA-029): the areas Shared and Personal while the list scrolls, on the stub.
 * Shared's row stays at the top while its rows pass, Personal's then takes its place; until its own row is
 * in view a copy of Personal's stands at the lower edge. Chromium only (`chromiumOnly`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { currentRows, flat, item, openTree, rowOf, seedTree, tree } from './boardTreeKit.ts';

const SEED = {
  folders: [],
  boards: [
    ...flat(30).boards,
    ...Array.from(
      { length: 30 },
      (_, i) => [`p-${String(i)}`, `Note ${String(i).padStart(3, '0')}`, 'personal'] as const,
    ),
  ],
};
const area = (page: Page): Locator => tree(page).locator('xpath=ancestor::*[@data-tree-area]');
const standIn = (page: Page): Locator => page.locator('[data-tree-pin]');
/** The top of `at` below the list's upper edge. */
const below = async (page: Page, at: Locator): Promise<number> =>
  Math.round(((await at.boundingBox())?.y ?? NaN) - ((await area(page).boundingBox())?.y ?? NaN));
/** What is drawn in the middle of `row`: whether the row itself, or something over it. */
const covered = (row: Locator): Promise<boolean> =>
  row.evaluate((r) => {
    const b = r.getBoundingClientRect();
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return top === null || !r.contains(top);
  });

test.describe('e2e:area-rows', () => {
  test('both areas are in sight at every scroll position', async ({ page }) => {
    await seedTree(page, SEED);
    await openTree(page, '/t/demo/admin');
    await expect(standIn(page)).toBeVisible();
    expect(await below(page, rowOf(page, 'Shared'))).toBe(0);
    await area(page).evaluate((a) => {
      a.scrollBy(0, 200);
    });
    await expect.poll(() => below(page, rowOf(page, 'Shared'))).toBe(0);
    expect(await covered(rowOf(page, 'Shared'))).toBe(false);
    // A click goes to the area; its own row then has the top, and the copy is gone.
    await standIn(page).click({ position: { x: 40, y: 14 } });
    await expect.poll(() => below(page, rowOf(page, 'Personal'))).toBe(0);
    await expect(standIn(page)).toBeHidden();
    await area(page).evaluate((a) => {
      a.scrollBy(0, 200);
    });
    await expect.poll(() => below(page, rowOf(page, 'Personal'))).toBe(0);
    expect(await covered(rowOf(page, 'Personal'))).toBe(false);
  });

  test('a row with the focus is never under a row that stays', async ({ page }) => {
    await seedTree(page, SEED);
    await openTree(page, '/t/demo/admin');
    await item(page, 'Shared').focus();
    for (const key of ['ArrowDown', 'ArrowUp'])
      for (let i = 0; i < 45; i++) {
        await page.keyboard.press(key);
        const hidden = await page.evaluate(() => {
          const row = document.activeElement?.firstElementChild;
          const b = row?.getBoundingClientRect();
          if (!row || !b) return 'no row';
          const at = [b.top + 3, b.bottom - 3].map((y) =>
            document.elementFromPoint(b.left + b.width / 2, y),
          );
          return at.every((e) => e !== null && row.contains(e)) ? '' : row.textContent;
        });
        expect(hidden).toBe('');
      }
    await expect(item(page, 'Shared')).toBeFocused();
  });

  test('a board from a link comes into view clear of both rows', async ({ page }) => {
    await seedTree(page, SEED);
    for (const [uid, name] of [
      ['m-20', 'Board 020'],
      ['p-15', 'Note 015'],
    ] as const) {
      await openTree(page, `/t/demo/board/${uid}`);
      await expect.poll(() => currentRows(page)).toEqual([`row ${name}`]);
      await expect(rowOf(page, name)).toBeInViewport({ ratio: 1 });
      expect(await covered(rowOf(page, name))).toBe(false);
    }
  });

  test('an area closed while its row stays: the list goes on from there', async ({ page }) => {
    await seedTree(page, SEED);
    await openTree(page, '/t/demo/admin');
    await area(page).evaluate((a) => {
      a.scrollTop = 300;
    });
    await rowOf(page, 'Shared').click();
    await expect(item(page, 'Shared')).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => below(page, rowOf(page, 'Shared'))).toBe(0);
    // Shared's row, and the air above Personal.
    await expect.poll(() => below(page, rowOf(page, 'Personal'))).toBe(28 + 8);
    // It is remembered.
    await page.reload();
    await tree(page).waitFor();
    await expect(item(page, 'Shared')).toHaveAttribute('aria-expanded', 'false');
    await expect(item(page, 'Personal')).toHaveAttribute('aria-expanded', 'true');
  });

  test('the notice opens by click and by the keyboard, and the area keeps its state', async ({
    page,
  }) => {
    await seedTree(page, flat(3));
    await openTree(page, '/t/demo/admin');
    await rowOf(page, 'Personal').locator('[data-tree-about]').click();
    const notice = page.getByRole('tooltip').filter({ hasText: 'Not private yet.' });
    await expect(notice).toBeVisible();
    await expect(item(page, 'Personal')).toHaveAttribute('aria-expanded', 'false');
    await page.mouse.move(700, 500);
    await page.mouse.wheel(0, 1);
    await item(page, 'Shared').focus();
    await expect(notice).toBeHidden();
    await page.keyboard.press('End');
    await expect(item(page, 'Personal')).toBeFocused();
    await expect(notice).toBeVisible();
  });
});
