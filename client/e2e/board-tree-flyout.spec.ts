/** `e2e:board-tree-flyout` (#877 part 4): the boards beside the collapsed menu, by mouse and by keyboard. */
import { expect, test, type Page } from '@playwright/test';
import { DEEP, many, menu, seedTree } from './boardTreeKit.ts';
import { animationsDone, open } from './helpers.ts';

const icon = (page: Page) => menu(page).getByRole('button', { name: 'Boards', exact: true });
const flyout = (page: Page) => page.getByRole('dialog', { name: 'Boards', exact: true });
const field = (page: Page) => flyout(page).getByRole('searchbox', { name: 'Filter boards' });
const row = (page: Page, name: string) =>
  flyout(page).getByRole('treeitem', { name, exact: true }).locator('> [data-tree-row]');

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
  });
});

test.describe('e2e:board-tree-flyout', () => {
  test('by mouse: open a folder, a board, and a press elsewhere closes it', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/admin');
    await icon(page).click();
    await expect(field(page)).toBeFocused();
    await animationsDone(page);
    const box = await flyout(page).boundingBox();
    expect(box?.width).toBe(320);
    // Beside the rail, not over it.
    expect(box?.x).toBeGreaterThanOrEqual(48);
    await row(page, 'Shop').click();
    await row(page, 'Conversion').click();
    await expect(page).toHaveURL(/\/board\/s-2\?/);
    await expect(flyout(page)).toHaveCount(0);
    await icon(page).click();
    await expect(
      flyout(page).getByRole('treeitem', { name: 'Conversion', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('[aria-current="page"]')).toHaveCount(1);
    await page.mouse.click(900, 700);
    await expect(flyout(page)).toHaveCount(0);
    await expect(icon(page)).toHaveAttribute('aria-current', 'page');
  });

  test('by keyboard: type, Enter; Escape goes back to the icon', async ({ page }) => {
    await seedTree(page, many());
    await open(page, '/t/demo/admin');
    await icon(page).focus();
    await page.keyboard.press('Enter');
    await expect(field(page)).toBeFocused();
    await page.keyboard.type('slow queries err');
    await expect(flyout(page).locator('mark')).toHaveText('Slow queries err');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Slow queries errors');
    await expect(flyout(page)).toHaveCount(0);
    await icon(page).focus();
    await page.keyboard.press('Enter');
    await expect(field(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(flyout(page)).toHaveCount(0);
    await expect(icon(page)).toBeFocused();
  });

  test('a menu, a dialog and a drag in it leave it open', async ({ page }) => {
    await seedTree(page, DEEP);
    await open(page, '/t/demo/admin');
    await icon(page).click();
    await row(page, 'Release health').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByRole('textbox', { name: 'Name' }).fill('Release notes');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Rename board' })).toHaveCount(0);
    await expect(row(page, 'Release notes')).toBeVisible();
    await expect(
      flyout(page).getByRole('treeitem', { name: 'Release notes', exact: true }),
    ).toBeFocused();
    const from = await row(page, 'Release notes').boundingBox();
    const to = await row(page, 'Shop').boundingBox();
    if (from === null || to === null) throw new Error('no rows');
    await page.mouse.move(from.x + 80, from.y + 14);
    await page.mouse.down();
    await page.mouse.move(from.x + 90, from.y + 8, { steps: 3 });
    await page.mouse.move(to.x + 80, to.y + 14, { steps: 5 });
    await page.mouse.up();
    await expect(flyout(page).getByText('Moved “Release notes” to Shop')).toBeVisible();
    await flyout(page).getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, 'Release notes')).toBeVisible();
  });

  test('its list scrolls by itself, inside a low window', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 500 });
    await seedTree(page, many(), ['web', 'pay', 'infra', 'queue', 'db']);
    await open(page, '/t/demo/admin');
    await icon(page).click();
    await animationsDone(page);
    const box = await flyout(page).boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(500);
    await field(page).press('ArrowDown');
    await page.keyboard.press('End');
    await expect(flyout(page).getByRole('treeitem', { name: 'Personal' })).toBeVisible();
  });
});
