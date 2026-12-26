/**
 * The board tree when answers are slow or missing (#877): `unit:board-tree-focus`,
 * `unit:board-tree-slow`. The stub answers at once, so each case delays what it is about.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import {
  api,
  current,
  dialog,
  focused,
  names,
  noDialog,
  pick,
  row,
  settle,
  show,
  slowTree,
  theTree,
} from '../../test/boardTree';
import { renderApp } from '../../test/renderApp';
import { MOTION_KEY } from '../../theme/motion';
import { boardTreeLoader } from '../BoardsNav';

afterEach(() => {
  boardTreeLoader.reset();
  vi.restoreAllMocks();
});

const nav = () => screen.getByRole('navigation', { name: 'Main' });
const press = (d: HTMLElement, name: string) => within(d).getByRole('button', { name });

/** Asks for a new folder with "+" and sends `name`. */
async function newFolder(user: Awaited<ReturnType<typeof show>>['user'], name: string) {
  await user.click(await within(nav()).findByRole('button', { name: 'New board or folder' }));
  await user.click(await screen.findByRole('menuitem', { name: 'New folder' }));
  const d = await dialog('New folder');
  await user.type(within(d).getByRole('textbox', { name: 'Name' }), `${name}{Enter}`);
}

describe('unit:board-tree-focus', () => {
  it('a deleted folder: the folder around it, once the tree is in', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['infra']);
    slowTree(a);
    await user.click(press(await pick(user, 'Kafka', 'Delete…'), 'Delete folder'));
    await noDialog();
    await settle();
    expect(screen.queryByRole('treeitem', { name: 'Kafka' })).toBeNull();
    expect(focused()).toBe('Infra');
  });

  it('a deleted board: its folder, and Boards at the top level', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['shop']);
    slowTree(a);
    await user.click(press(await pick(user, 'Carts', 'Delete…'), 'Delete'));
    await noDialog();
    await settle();
    expect(focused()).toBe('Shop');
    await user.click(press(await pick(user, 'Payments', 'Delete…'), 'Delete'));
    await noDialog();
    await settle();
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Boards' }));
  });

  it('a moved row: the row where it is now, else the closed folder it went to', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['infra']);
    slowTree(a);
    const move = async (name: string, to: string): Promise<void> => {
      const d = await pick(user, name, 'Move to…');
      await user.click(within(d).getByRole('treeitem', { name: to }));
      await user.click(press(d, 'Move'));
      await noDialog();
      await settle();
    };
    await move('Payments', 'Infra');
    expect(row('Payments')).toHaveAttribute('aria-level', '2');
    expect(focused()).toBe('Payments');
    await move('Payments', 'Shop');
    expect(focused()).toBe('Shop');
  });

  it('a new folder takes the focus only from where the dialog left it', async () => {
    const { user, api: a } = await show('/t/demo/admin');
    slowTree(a);
    await newFolder(user, 'Redis');
    await noDialog();
    await settle();
    expect(focused()).toBe('Redis');

    await newFolder(user, 'Search');
    await noDialog();
    await settle(50);
    const metrics = within(nav()).getByRole('link', { name: 'Metrics' });
    act(() => {
      metrics.focus();
    });
    await settle();
    expect(names()).toContain('Search');
    expect(document.activeElement).toBe(metrics);
  });

  it('a row someone went on to keeps the focus', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['infra']);
    slowTree(a);
    await user.click(press(await pick(user, 'Kafka', 'Delete…'), 'Delete folder'));
    await noDialog();
    await settle(50);
    act(() => {
      row('Shop').focus();
    });
    await settle();
    expect(focused()).toBe('Shop');
  });
});

describe('unit:board-tree-slow', () => {
  it('"+" is there once the tree is, and no request waits for it', async () => {
    const a = api();
    vi.spyOn(a, 'getBoardTree').mockRejectedValueOnce(new ApiError('network', 'x'));
    const { user } = renderApp('/t/demo/admin', { api: a });
    await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav()).findByText('Could not load boards')).toBeVisible();
    expect(within(nav()).queryByRole('button', { name: 'New board or folder' })).toBeNull();
    await user.click(within(nav()).getByRole('button', { name: 'Retry' }));
    await theTree();
    expect(within(nav()).getByRole('button', { name: 'New board or folder' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a dialog asked for before the menu was collapsed does not come back', async () => {
    const { user } = await show('/t/demo/admin');
    await user.click(within(nav()).getByRole('button', { name: 'New board or folder' }));
    await user.click(await screen.findByRole('menuitem', { name: 'New folder' }));
    await dialog('New folder');
    act(() => {
      document.querySelector<HTMLElement>('aside [aria-label="Collapse sidebar"]')?.click();
    });
    await noDialog();
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    await theTree();
    await settle(50);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('two quick Enters send once: a folder and a board', async () => {
    const { user, api: a } = await show('/t/demo/admin');
    const slow = <T,>(f: () => Promise<T>) =>
      new Promise<T>((r) =>
        setTimeout(() => {
          r(f());
        }, 100),
      );
    const folder = a.createFolder.bind(a);
    const board = a.createBoard.bind(a);
    const folders = vi
      .spyOn(a, 'createFolder')
      .mockImplementation((...p) => slow(() => folder(...p)));
    const boards = vi.spyOn(a, 'createBoard').mockImplementation((...p) => slow(() => board(...p)));
    await newFolder(user, 'Redis{Enter}');
    await noDialog();
    expect(folders).toHaveBeenCalledTimes(1);
    const d = await pick(user, 'Shop', 'New board here');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Baskets{Enter}{Enter}');
    await noDialog();
    expect(boards).toHaveBeenCalledTimes(1);
  });

  it('an answer after Cancel leaves the next dialog, its input and the focus alone', async () => {
    const { user, api: a } = await show('/t/demo/admin');
    const make = a.createFolder.bind(a);
    const rename = a.getBoard.bind(a);
    const wait = () => new Promise((r) => setTimeout(r, 400));
    vi.spyOn(a, 'createFolder').mockImplementation(async (...p) => {
      await wait();
      return make(...p);
    });
    vi.spyOn(a, 'getBoard').mockImplementation(async (...p) => {
      await wait();
      return rename(...p);
    });
    const next = async (): Promise<void> => {
      await noDialog();
      const d = await pick(user, 'Shop', 'Rename');
      const name = within(d).getByRole('textbox', { name: 'Name' });
      await user.type(name, ' two');
      await settle(600);
      expect(within(await dialog()).getByRole('textbox', { name: 'Name' })).toHaveValue('Shop two');
      expect(document.activeElement).toBe(name);
      await user.click(press(d, 'Cancel'));
      await noDialog();
    };
    await newFolder(user, 'Redis');
    await user.click(press(await dialog(), 'Cancel'));
    await next();
    expect(names()).toContain('Redis');
    const d = await pick(user, 'Overview', 'Rename');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), ' 2{Enter}');
    await user.click(press(d, 'Cancel'));
    await next();
    expect(names()).toContain('Overview 2');
  });

  it('a new board whose folder, the only one, was deleted: says so and goes to the top', async () => {
    const a = api();
    for (const f of ['kafka', 'empty', 'infra']) await a.deleteFolder('demo', f);
    const { user } = await show('/t/demo/admin', [], a);
    const create = vi.spyOn(a, 'createBoard');
    const d = await pick(user, 'Shop', 'New board here');
    await a.deleteFolder('demo', 'shop');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Baskets{Enter}');
    await waitFor(() => {
      expect(within(d).queryByRole('button', { name: /Folder/ })).toBeNull();
    });
    expect(within(d).getByRole('alert')).toHaveTextContent('deleted meanwhile');
    await user.click(press(d, 'Create'));
    await noDialog();
    expect(create.mock.lastCall?.[2]).toBe('root');
  });

  it('a folder made while Boards is closed opens it, and the page has its status line all along', async () => {
    const { user } = await show('/t/demo/admin');
    const status = within(nav()).getByRole('status');
    const boards = () => within(nav()).getByRole('button', { name: 'List of boards' });
    await user.click(boards());
    await settle();
    expect(status).toBeInTheDocument();
    await newFolder(user, 'Redis');
    await noDialog();
    expect(status).toHaveTextContent('Created “Redis”');
    expect(boards()).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => {
      expect(focused()).toBe('Redis');
    });
  });

  it('closing Boards leaves one current row at once', async () => {
    localStorage.setItem(MOTION_KEY, 'full');
    const { user } = await show('/t/demo/board/lag');
    await waitFor(() => {
      expect(current()).toEqual(['row Lag']);
    });
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    expect(current()).toEqual(['Boards']);
  });
});
