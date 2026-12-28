/** Seeds and lookups of the board tree specs (#877): the stub's boards and folders, and rows. */
import { type Locator, type Page } from '@playwright/test';
import { open } from './helpers.ts';

type Folder = readonly [uid: string, title: string, parent?: string];
type Board = readonly [uid: string, title: string, folder?: string];
export interface TreeSeed {
  readonly folders: readonly Folder[];
  readonly boards: readonly Board[];
  /** The server says that Personal is private (#879). */
  readonly private?: true;
}

/** Five levels, long names, and boards at each. */
export const DEEP: TreeSeed = {
  folders: [
    ['infra', 'Infrastructure'],
    ['kafka', 'Kafka', 'infra'],
    ['prod', 'Production', 'kafka'],
    ['eu', 'Europe west', 'prod'],
    ['zone', 'Zone b, spare brokers kept warm', 'eu'],
    ['pg', 'Postgres', 'infra'],
    ['shop', 'Shop'],
    ['old', 'Archive'],
    ['team', 'Platform team weekly reviews and reports'],
  ],
  boards: [
    ['k-1', 'Consumer lag by partition and group', 'zone'],
    ['k-2', 'Broker disks', 'zone'],
    ['k-3', 'Topics', 'kafka'],
    ['k-4', 'Throughput', 'kafka'],
    ['p-1', 'Replication', 'pg'],
    ['s-1', 'Basket size', 'shop'],
    ['s-2', 'Conversion', 'shop'],
    ['t-1', 'Release health'],
    ['t-2', 'Service health'],
  ],
};

/** Both areas (#879), a few boards in each. */
export const AREAS: TreeSeed = {
  folders: [
    ['infra', 'Infrastructure'],
    ['kafka', 'Kafka', 'infra'],
    ['shop', 'Shop'],
    ['drafts', 'Drafts', 'personal'],
    ['tries', 'Load tests', 'drafts'],
  ],
  boards: [
    ['k-3', 'Topics', 'kafka'],
    ['s-1', 'Basket size', 'shop'],
    ['t-1', 'Release health'],
    ['t-2', 'Service health'],
    ['n-1', 'Disk notes', 'drafts'],
    ['n-2', 'My morning look', 'personal'],
  ],
};

/** `n` boards at the top level, `m-0` first in the list. */
export const flat = (n: number): TreeSeed => ({
  folders: [],
  boards: Array.from({ length: n }, (_, i) => [
    `m-${String(i)}`,
    `Board ${String(i).padStart(3, '0')}`,
  ]),
});

/** Puts `seed` in the stub, and the folders `opened`, before the page's first script. */
export async function seedTree(
  page: Page,
  seed: TreeSeed,
  opened: readonly string[] = [],
  theme: 'dark' | 'light' = 'dark',
): Promise<void> {
  const { folders, boards, private: isPrivate } = seed;
  await page.addInitScript(
    ([f, b, state, t]) => {
      localStorage.setItem('pulsus-dash.stub.folders', f);
      localStorage.setItem('pulsus-dash.stub.boards', b);
      localStorage.setItem('pulsus-dash.theme', t);
      // Only for the first load: a reload keeps what the page stored.
      if (localStorage.getItem('pulsus-dash.boardTree') === null)
        localStorage.setItem('pulsus-dash.boardTree', state);
    },
    [
      JSON.stringify({
        folders: folders.map(([uid, title, parent = 'root']) => ({ uid, title, parent })),
        boards: Object.fromEntries(
          boards.flatMap(([uid, , folder]) => (folder === undefined ? [] : [[uid, folder]])),
        ),
        ...(isPrivate === true ? { private: true } : {}),
      }),
      JSON.stringify(
        boards.map(([uid, title]) => ({
          uid,
          title,
          updatedAt: '2026-11-10T08:00:00.000Z',
          spec: { title, panels: [], sections: [] },
        })),
      ),
      JSON.stringify({ open: true, folders: opened }),
      theme,
    ] as const,
  );
}

export const menu = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' });
export const tree = (page: Page): Locator => menu(page).getByRole('tree', { name: 'Boards' });
/** A folder's or a board's item. */
export const item = (page: Page, name: string): Locator =>
  tree(page).getByRole('treeitem', { name, exact: true });
/** Its row, without the rows in it. */
export const rowOf = (page: Page, name: string): Locator =>
  item(page, name).locator('> [data-tree-row]');

export async function openTree(page: Page, url: string): Promise<void> {
  await open(page, url);
  await tree(page).waitFor();
}

/** What each current-page row is: the tree's by name, else its text. */
export const currentRows = (page: Page): Promise<string[]> =>
  menu(page).evaluate((nav) =>
    [...nav.querySelectorAll('[aria-current="page"]')].map((e) =>
      e.getAttribute('role') === 'treeitem'
        ? `row ${document.getElementById(e.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''}`
        : e.textContent,
    ),
  );

/** A drag of a row by the mouse: `over` holds it there, `drop` lets go. */
export async function startDrag(page: Page, name: string): Promise<void> {
  await rowOf(page, name).hover();
  await page.mouse.down();
  const box = await rowOf(page, name).boundingBox();
  if (box === null) throw new Error(`no row ${name}`);
  // Past the distance that makes a press a drag.
  await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2 + 4, { steps: 3 });
}
export async function dragOver(page: Page, to: Locator): Promise<void> {
  const box = await to.boundingBox();
  if (box === null) throw new Error('no target');
  await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 4 });
}
export async function dragTo(page: Page, name: string, to: Locator): Promise<void> {
  await startDrag(page, name);
  await dragOver(page, to);
  await page.mouse.up();
}
/** The menu's filter with `text` in it. */
export async function filterFor(page: Page, text: string): Promise<Locator> {
  await menu(page).getByRole('button', { name: 'Filter boards' }).click();
  const field = menu(page).getByRole('searchbox', { name: 'Filter boards' });
  await field.fill(text);
  return field;
}
