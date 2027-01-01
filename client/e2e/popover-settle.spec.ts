/**
 * Menus and Select lists settle in every engine (#322's zoom from the origin): the popover zooms
 * open, its items hold still and take a click, and the chosen item closes it and applies. The
 * actions run with a short timeout, so a popover that never settles (an item that is never stable,
 * a list that closes on the release of the press that opened it, an exit that never ends) fails
 * here, not as a later spec's timeout.
 */
import { expect, test, type Page } from '@playwright/test';
import { open, openUserMenu } from './helpers.ts';

const QUICK = { timeout: 5_000 };

declare global {
  interface Window {
    __overflow?: number;
  }
}

/** How far the page is wider than the viewport (px). */
async function wideBy(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/**
 * Notes, every frame, the most the page is wider than the viewport: a popover zooming from a start measured before it was placed sits off screen and
 * widens the page, which in engines with space-taking scrollbars moves the layout under it.
 */
async function watchOverflow(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = document.documentElement;
    window.__overflow = -Infinity;
    const tick = (): void => {
      window.__overflow = Math.max(
        window.__overflow ?? -Infinity,
        root.scrollWidth - root.clientWidth,
      );
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function maxOverflow(page: Page): Promise<number> {
  return page.evaluate(() => window.__overflow ?? NaN);
}

/** No popover is left in the page: none open, none still exiting or entering. */
async function expectNoPopover(page: Page): Promise<void> {
  await expect(page.locator('.react-aria-Popover, [data-trigger]')).toHaveCount(0, QUICK);
}

test.describe('popover settle (#322)', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('a menu item takes the click, the menu closes and the choice applies', async ({ page }) => {
    await open(page, '/t/demo/boards');
    const before = await page.locator('html').getAttribute('data-theme');
    const next = before === 'light' ? 'Dark' : 'Light';
    const base = await wideBy(page);
    await watchOverflow(page);
    const menu = await openUserMenu(page);
    // The release of the press that opened the menu chose nothing: the menu stays open.
    await expect(menu).toBeVisible(QUICK);
    expect(await page.locator('html').getAttribute('data-theme')).toBe(before);
    await menu.getByRole('menuitemradio', { name: next }).click(QUICK);
    await expect(page.locator('html')).toHaveAttribute('data-theme', next.toLowerCase(), QUICK);
    await expectNoPopover(page);
    expect(await maxOverflow(page), 'page overflow while the menu zoomed (px)').toBe(base);
    // Open again: the popover settles (no entering state left) and is gone after Escape.
    await openUserMenu(page);
    const pop = page.locator('[data-trigger="MenuTrigger"]');
    await expect(pop).not.toHaveAttribute('data-entering', /.*/, QUICK);
    await page.keyboard.press('Escape');
    await expectNoPopover(page);
  });

  test('a Select option takes the click, the list closes and the choice applies', async ({
    page,
  }) => {
    await open(page, '/t/demo/board/b-1');
    await page.getByRole('button', { name: /^Panel menu: Request rate/ }).click();
    await page.getByRole('menuitem', { name: 'Edit panel' }).click(QUICK);
    const editor = page.getByRole('dialog', { name: 'Edit panel' });
    await editor.waitFor();
    await expectNoPopover(page);
    const base = await wideBy(page);
    await watchOverflow(page);
    await editor.getByRole('button', { name: /Visualisation$/ }).click(QUICK);
    await expect(page.getByRole('listbox')).toBeVisible(QUICK);
    await page.getByRole('option', { name: 'Bars', exact: true }).click(QUICK);
    await expect(page.getByRole('listbox')).toHaveCount(0, QUICK);
    await expectNoPopover(page);
    await expect(editor.getByRole('button', { name: /^Bars Visualisation$/ })).toBeVisible(QUICK);
    expect(await maxOverflow(page), 'page overflow while the list zoomed (px)').toBe(base);
  });
});
