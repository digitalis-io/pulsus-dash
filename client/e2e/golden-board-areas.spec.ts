/**
 * `golden:board-areas` (#879, IA-029): Shared and Personal in the menu in both themes, on the stub: both
 * with boards, Personal's copy at the lower edge, Personal at the top, empty ones, the notice, the move's
 * question and its Undo. Chromium only (T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import {
  AREAS,
  currentRows,
  flat,
  headerDone,
  item,
  openTree,
  rowOf,
  seedTree,
  type TreeSeed,
} from './boardTreeKit.ts';

const LONG: TreeSeed = {
  folders: AREAS.folders,
  boards: [...flat(26).boards, ...AREAS.boards],
};
const moveTo = async (page: Page, name: string, to: string): Promise<void> => {
  await rowOf(page, name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('treeitem', { name: to, exact: true }).click();
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
};

interface Scene {
  readonly seed: TreeSeed;
  readonly opened?: readonly string[];
  readonly act: (page: Page) => Promise<void>;
  readonly dialog?: true;
}
const SCENES: Readonly<Record<string, Scene>> = {
  both: {
    seed: AREAS,
    opened: ['drafts'],
    act: async (page) => {
      await item(page, 'Disk notes').getByRole('link').click();
      await expect.poll(() => currentRows(page)).toEqual(['row Disk notes']);
      await page.mouse.move(700, 500);
    },
  },
  below: { seed: LONG, act: async (page) => page.locator('[data-tree-pin]').waitFor() },
  top: {
    seed: {
      folders: AREAS.folders,
      boards: [
        ...LONG.boards,
        ...flat(20).boards.map(([u, t]) => [`q${u}`, `Note ${t}`, 'personal'] as const),
      ],
    },
    act: async (page) => {
      // On its name: the ⓘ beside it opens the notice.
      await page.locator('[data-tree-pin]').click({ position: { x: 40, y: 14 } });
      await page.mouse.move(700, 500);
      const area = page.locator('[data-tree-area]');
      const top = (): Promise<number> => area.evaluate((a) => a.scrollTop);
      let last = -1;
      // The scrolling has ended.
      await expect
        .poll(async () => {
          const before = last;
          last = await top();
          return last > 0 && last === before;
        })
        .toBe(true);
      await area.evaluate((a) => {
        a.scrollTop += 98;
      });
    },
  },
  empty: {
    seed: flat(2),
    act: async (page) => {
      await rowOf(page, 'Personal').click();
      await rowOf(page, 'Personal').locator('[data-tree-about]').click();
      await page.getByRole('tooltip').waitFor();
    },
  },
  undo: {
    seed: AREAS,
    act: async (page) => {
      await moveTo(page, 'Release health', 'Personal');
      await page.getByRole('button', { name: 'Undo' }).waitFor();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(item(page, 'Release health')).toBeFocused();
    },
  },
  picker: {
    seed: AREAS,
    dialog: true,
    act: async (page) => {
      await rowOf(page, 'Release health').click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Move to…' }).click();
      await page.getByRole('dialog').getByRole('treeitem', { name: 'Drafts' }).click();
    },
  },
  question: {
    seed: { ...AREAS, private: true },
    dialog: true,
    act: async (page) => {
      await moveTo(page, 'Infrastructure', 'Personal');
      await expect(page.getByRole('button', { name: 'Move to Personal' })).toBeEnabled();
    },
  },
};

for (const [name, scene] of Object.entries(SCENES)) {
  for (const theme of ['dark', 'light'] as const) {
    test(`golden:board-areas ${name} ${theme}`, async ({ page }) => {
      await seedTree(page, scene.seed, scene.opened, theme);
      await openTree(page, '/t/demo/admin');
      await scene.act(page);
      await headerDone(page);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.evaluate(() => {
        document.getAnimations().forEach((a) => {
          a.finish();
        });
      });
      const file = `${name}-${theme}.png`;
      if (scene.dialog) await expect(page.getByRole('dialog')).toHaveScreenshot(file);
      else
        await expect(page).toHaveScreenshot(file, {
          clip: { x: 0, y: 0, width: 460, height: 760 },
        });
    });
  }
}
