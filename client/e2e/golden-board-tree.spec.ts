/**
 * `golden:board-tree` (#877): the menu's tree in both themes, and its dialogs, on the stub: three
 * levels with the current board, five levels with long names, the softer mark, edge fades, a row
 * hovered and focused, a failure, no boards, a drag over a folder that takes it and one that can't, the
 * filter; Move and Delete. Chromium only (T05-005).
 */
import { expect, test, type Page } from '@playwright/test';
import {
  currentRows,
  DEEP,
  dragOver,
  filterFor,
  flat,
  headerDone,
  item,
  menu,
  rowOf,
  seedTree,
  startDrag,
  tree,
  type TreeSeed,
} from './boardTreeKit.ts';
import { open } from './helpers.ts';

interface Scene {
  readonly seed: TreeSeed;
  readonly url: string;
  readonly opened?: readonly string[];
  readonly act: (page: Page) => Promise<void>;
  readonly dialog?: true;
}
const KAFKA = ['infra', 'kafka'];
const marked = (name: string) => async (page: Page) => {
  await expect.poll(() => currentRows(page)).toEqual([name]);
};
const ask = (what: string) => async (page: Page) => {
  await rowOf(page, 'Kafka').click({ button: 'right' });
  await page.getByRole('menuitem', { name: what }).click();
  await page.getByRole('dialog').waitFor();
  await expect(page.locator('[data-lazy-dialog]')).toHaveCount(0);
};

const SCENES: Readonly<Record<string, Scene>> = {
  levels: { seed: DEEP, url: 'board/k-3', opened: KAFKA, act: marked('row Topics') },
  deep: {
    seed: DEEP,
    url: 'board/k-1',
    act: marked('row Consumer lag by partition and group'),
  },
  closed: {
    seed: DEEP,
    url: 'board/k-3',
    act: async (page) => {
      await marked('row Topics')(page);
      await rowOf(page, 'Infrastructure').click();
      await page.mouse.move(700, 500);
      await marked('Boards')(page);
    },
  },
  fades: { seed: flat(30), url: 'board/m-14', act: marked('row Board 014') },
  hover: {
    seed: DEEP,
    url: 'board/k-3',
    opened: KAFKA,
    act: async (page) => {
      await rowOf(page, 'Throughput').hover();
      await page.getByRole('tooltip').waitFor();
    },
  },
  focus: {
    seed: DEEP,
    url: 'board/k-3',
    opened: KAFKA,
    act: async (page) => {
      await item(page, 'Throughput').focus();
      await page.keyboard.press('ArrowDown');
      await expect(item(page, 'Topics')).toBeFocused();
    },
  },
  failure: {
    seed: DEEP,
    url: 'admin',
    act: async (page) => {
      await page.evaluate(() => {
        localStorage.setItem('pulsus-dash.stub.failTree', '9');
      });
      await page.reload();
      await menu(page).getByRole('alert').waitFor();
    },
  },
  none: {
    seed: { folders: [], boards: [] },
    url: 'admin',
    act: async (page) => {
      // The stub's own three.
      for (let left = 3; left > 0; left--) {
        // And the two areas.
        await expect(tree(page).getByRole('treeitem')).toHaveCount(left + 2);
        await item(page, 'Shared').getByRole('treeitem').first().focus();
        await page.keyboard.press('Delete');
        await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
      }
      await menu(page).getByRole('button', { name: 'New board', exact: true }).waitFor();
    },
  },
  // The browser draws the label under the pointer itself: it is in no picture. The dragged row stands clear
  // of the list's lower edge: near it a drag scrolls the list, by as much as the machine's pace allows.
  drop: {
    seed: DEEP,
    url: 'admin',
    opened: ['shop'],
    act: async (page) => {
      await startDrag(page, 'Checkout latency');
      await dragOver(page, rowOf(page, 'Basket size'));
      await expect(item(page, 'Shop')).toHaveAttribute('data-drop', '');
      expect(await page.locator('[data-tree-area]').evaluate((a) => a.scrollTop)).toBe(0);
    },
  },
  bar: {
    seed: { ...DEEP, folders: [...DEEP.folders, ['twin', 'kafka', 'shop']] },
    url: 'admin',
    opened: ['infra', 'shop'],
    act: async (page) => {
      await startDrag(page, 'Kafka');
      await dragOver(page, rowOf(page, 'Conversion'));
      await page.getByRole('tooltip').waitFor();
    },
  },
  filter: {
    seed: DEEP,
    url: 'board/k-3',
    act: async (page) => {
      await filterFor(page, 'to');
      await expect(rowOf(page, 'Topics').locator('mark')).toBeVisible();
      await marked('row Topics')(page);
      await page.mouse.move(700, 500);
    },
  },
  move: {
    seed: DEEP,
    url: 'admin',
    opened: KAFKA,
    dialog: true,
    act: async (page) => {
      await ask('Move to…')(page);
      await page.getByRole('dialog').getByRole('treeitem', { name: 'Shop' }).click();
    },
  },
  delete: { seed: DEEP, url: 'admin', opened: KAFKA, dialog: true, act: ask('Delete…') },
};

for (const [name, scene] of Object.entries(SCENES)) {
  for (const theme of ['dark', 'light'] as const) {
    test(`golden:board-tree ${name} ${theme}`, async ({ page }) => {
      await seedTree(page, scene.seed, scene.opened, theme);
      await open(page, `/t/demo/${scene.url}`);
      await tree(page).waitFor();
      await scene.act(page);
      await headerDone(page);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.evaluate(() => {
        document.getAnimations().forEach((a) => {
          a.finish();
        });
      });
      if (scene.dialog) {
        await expect(page.getByRole('dialog')).toHaveScreenshot(`${name}-${theme}.png`);
      } else {
        await expect(page).toHaveScreenshot(`${name}-${theme}.png`, {
          clip: { x: 0, y: 0, width: 460, height: 760 },
        });
      }
    });
  }
}
