/**
 * `e2e:boards-page-folders` (#877 part 3): the Boards page with folders and search, a board's place in the
 * header, Move and Make a copy from the board itself. On the stub.
 */
import { expect, test, type Page } from '@playwright/test';
import { DEEP, many, seedTree } from './boardTreeKit.ts';
import { animationsDone, open } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const field = (page: Page) => main(page).getByRole('searchbox', { name: 'Search boards' });
const table = (page: Page, name: string) => page.getByRole('table', { name });
const crumbs = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' });
const place = (page: Page) => page.getByRole('button', { name: 'Move or copy this board' });

test.describe('e2e:boards-page-folders', () => {
  test('type, arrow, Enter: a board five folders down, with its path', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/boards');
    await expect(table(page, 'Boards in Shared')).toBeVisible();
    await page.keyboard.type('consumer');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue('consumer');
    const row = table(page, 'Boards and folders found').getByRole('row').nth(1);
    await expect(row).toContainText('Consumer lag by partition and group');
    await expect(row.getByRole('link').nth(1)).toHaveText(
      'Shared / Infrastructure / Kafka / Production / Europe west / Zone b, spare brokers kept warm',
    );
    await page.keyboard.press('ArrowDown');
    await expect(row.getByRole('link').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/board\/k-1\?/);
  });

  test('a folder and a search survive a reload, and Back goes the same way', async ({ page }) => {
    await seedTree(page, many());
    await open(page, '/t/demo/boards');
    await table(page, 'Boards in Shared').getByRole('link', { name: 'Infrastructure' }).click();
    await table(page, 'Boards in Infrastructure').getByRole('link', { name: 'Databases' }).click();
    await expect(page).toHaveURL(/folder=db/);
    await page.reload();
    await expect(table(page, 'Boards in Databases').getByRole('row')).toHaveCount(16);
    await field(page).fill('slow');
    await expect(page).toHaveURL(/q=slow/);
    await page.reload();
    await expect(table(page, 'Boards and folders found').getByRole('row')).toHaveCount(6);
    await page.goBack();
    await expect(table(page, 'Boards in Infrastructure')).toBeVisible();
  });

  test('a long list keeps the row with the focus in view', async ({ page }) => {
    await seedTree(page, many());
    await open(page, '/t/demo/boards');
    await page.keyboard.type('overview');
    const rows = table(page, 'Boards and folders found').locator('tbody tr');
    await expect(rows).toHaveCount(26);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await expect(rows.last().getByRole('link').first()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toBeInViewport({ ratio: 1 });
  });

  test("from the board's own page: where it is, Move and Undo, and a copy", async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/board/k-3');
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Infra/, /Kafka/]);
    await page.mouse.move(700, 500);
    await place(page).hover();
    await expect(page.getByRole('tooltip')).toHaveText('In Shared / Infrastructure / Kafka');
    await place(page).click();
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    await page.getByRole('dialog').getByRole('treeitem', { name: 'Shop' }).click();
    await page.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Shop/]);
    await expect(place(page)).toBeFocused();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(crumbs(page).getByRole('listitem')).toHaveText([/Boards/, /Infra/, /Kafka/]);

    await place(page).click();
    await page.getByRole('menuitem', { name: 'Make a copy…' }).click();
    const d = page.getByRole('dialog', { name: 'Make a copy of “Topics”' });
    await expect(d.getByRole('textbox', { name: 'Name' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Topics (copy)' })).toBeVisible();
    await crumbs(page).getByRole('link', { name: 'Kafka' }).click();
    await expect(table(page, 'Boards in Kafka').getByRole('link', { name: /^T/ })).toHaveText([
      'Throughput',
      'Topics',
      'Topics (copy)',
    ]);
  });

  test('the menu of a folder in the tree shows it on the page', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/admin');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await nav.getByRole('treeitem', { name: 'Shop' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Show on the Boards page' }).click();
    await expect(table(page, 'Boards in Shop').getByRole('row')).toHaveCount(3);
  });

  test('on a phone nothing is wider than the screen, and each target is large enough', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedTree(page, DEEP);
    const fits = async (what: string): Promise<void> => {
      await animationsDone(page);
      const w = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(w, what).toBe(390);
      const small = await page
        .locator('main a:visible, main button:visible, header a:visible, header button:visible')
        .evaluateAll((all) =>
          all
            .map((e) => [e.textContent, e.getBoundingClientRect()] as const)
            .filter(([, b]) => b.height < 23.5 || b.right > 390.5)
            .map(([text]) => text),
        );
      expect(small, what).toEqual([]);
    };
    await open(page, '/t/demo/boards?folder=zone');
    await expect(table(page, 'Boards in Zone b, spare brokers kept warm')).toBeVisible();
    await fits('five folders deep');
    await field(page).fill('to');
    await expect(table(page, 'Boards and folders found')).toBeVisible();
    await fits('a search');
    await open(page, '/t/demo/board/k-1');
    // Of the way here only the last folder.
    await expect(crumbs(page).getByRole('link')).toHaveText(['Zone b, spare brokers kept warm']);
    await expect(place(page)).toBeInViewport({ ratio: 1 });
    await fits('a board');
  });
});
