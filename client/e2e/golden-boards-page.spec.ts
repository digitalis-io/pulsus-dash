/**
 * `golden:boards-page` (#877 parts 3 and 4), on the stub in both themes: the Boards page at the top level, in a
 * folder, for a folder that isn't there and with a search, the deleted boards, a board's way in the header, the dialog for a copy, and the boards beside the
 * collapsed menu. Chromium only (T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import { many, menu, seedTree } from './boardTreeKit.ts';
import { open } from './helpers.ts';

interface Scene {
  readonly url: string;
  readonly act: (page: Page) => Promise<void>;
  readonly of: 'page' | 'header' | 'dialog' | 'corner';
  readonly phone?: true;
  /** A window of 768 px. */
  readonly narrow?: true;
  readonly rail?: true;
}
const ready = (name: string) => async (page: Page) => {
  await page.getByRole('table', { name }).waitFor();
  // The dates are in: on a phone the column of the names is there, but not shown.
  await expect(page.getByRole('main').getByText('Ada Admin').first()).toBeAttached();
};
const found = async (page: Page): Promise<void> => {
  await page.getByRole('searchbox', { name: 'Search boards' }).fill('consumers');
  await page.getByRole('table', { name: 'Boards and folders found' }).waitFor();
  // The server has answered too: the number is there.
  await expect(page.locator('main [data-tree-filter]')).toContainText(/\d/);
};
const way = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'Move or copy this board' }).waitFor();
};

const SCENES: Readonly<Record<string, Scene>> = {
  top: { url: 'boards', act: ready('Boards in Shared'), of: 'page' },
  folder: { url: 'boards?folder=eu', act: ready('Boards in Europe west'), of: 'page' },
  personal: { url: 'boards?folder=personal', act: ready('Boards in Personal'), of: 'page' },
  search: { url: 'boards', act: found, of: 'page' },
  'phone-folder': {
    url: 'boards?folder=eu',
    act: ready('Boards in Europe west'),
    of: 'page',
    phone: true,
  },
  'phone-search': { url: 'boards', act: found, of: 'page', phone: true },
  way: { url: 'board/eu-0-1', act: way, of: 'header' },
  'phone-way': { url: 'board/eu-0-1', act: way, of: 'header', phone: true },
  'narrow-way': { url: 'board/eu-0-1', act: way, of: 'header', narrow: true },
  gone: {
    url: 'boards?folder=nope',
    act: (page) => page.getByText('This folder can’t be opened').waitFor(),
    of: 'page',
  },
  deleted: {
    url: 'boards',
    act: async (page) => {
      const table = page.getByRole('table', { name: 'Boards in Shared' });
      for (const name of ['Release health', 'Company overview']) {
        await table.getByRole('button', { name: `Actions for ${name}` }).click();
        await page.getByRole('menuitem', { name: 'Delete…' }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
        await table.getByRole('link', { name }).waitFor({ state: 'detached' });
      }
      await page.getByRole('button', { name: 'Deleted boards' }).click();
      const back = page.getByRole('button', { name: 'Bring back' });
      await expect(back).toHaveCount(2);
      await back.first().click();
      await page.getByRole('button', { name: 'Open' }).waitFor();
      await page.mouse.move(0, 0);
    },
    of: 'page',
  },
  copy: {
    url: 'board/eu-0-1',
    act: async (page) => {
      await page.getByRole('button', { name: 'Move or copy this board' }).click();
      await page.getByRole('menuitem', { name: 'Make a copy…' }).click();
      await page.getByRole('dialog').getByRole('textbox', { name: 'Name' }).waitFor();
    },
    of: 'dialog',
  },
  flyout: {
    url: 'board/eu-0-1',
    act: async (page) => {
      await menu(page).getByRole('button', { name: 'Boards', exact: true }).click();
      await page.locator('[role="treeitem"][aria-current="page"]').waitFor();
      await page.mouse.move(1000, 700);
    },
    of: 'corner',
    rail: true,
  },
};

for (const [name, scene] of Object.entries(SCENES))
  test.describe(() => {
    // On a phone no room is kept for a scroll bar.
    test.use({ hasTouch: scene.phone === true });
    for (const theme of ['dark', 'light'] as const)
      test(`golden:boards-page ${name} ${theme}`, async ({ page }) => {
        if (scene.phone) await page.setViewportSize({ width: 390, height: 844 });
        if (scene.narrow) await page.setViewportSize({ width: 768, height: 900 });
        await seedTree(page, many(), [], theme);
        if (scene.rail)
          await page.addInitScript(() => {
            localStorage.setItem('pulsus-dash.sidebar', 'collapsed');
          });
        await open(page, `/t/demo/${scene.url}`);
        await scene.act(page);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.evaluate(() => {
          document.getAnimations().forEach((a) => {
            a.finish();
          });
        });
        const file = `${name}-${theme}.png`;
        if (scene.of === 'dialog') await expect(page.getByRole('dialog')).toHaveScreenshot(file);
        else if (scene.of === 'header')
          await expect(page.getByRole('banner')).toHaveScreenshot(file);
        else if (scene.of === 'corner')
          await expect(page).toHaveScreenshot(file, {
            clip: { x: 0, y: 0, width: 420, height: 720 },
          });
        else await expect(page.getByRole('main')).toHaveScreenshot(file);
      });
  });
