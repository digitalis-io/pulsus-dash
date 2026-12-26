/**
 * The board tree when answers are slow or missing (#877): `unit:board-tree-focus`,
 * `unit:board-tree-slow`, `unit:board-tree-reveal`. The stub answers at once, so each case delays what it is about.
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

  it('once the focus went to Boards, a later change leaves it alone', async () => {
    const { user, api: a, router, queryClient } = await show('/t/demo/admin');
    slowTree(a, 20);
    await user.click(press(await pick(user, 'Payments', 'Delete…'), 'Delete'));
    await noDialog();
    await settle();
    expect(document.activeElement).toBe(within(nav()).getByRole('link', { name: 'Boards' }));
    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    await act(() => a.createFolder('demo', 'Redis', 'root'));
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(names()).toContain('Redis');
    });
    expect(document.activeElement).toBe(document.body);
    await act(() => router.navigate('/t/demo/board/over'));
    await waitFor(() => {
      expect(current()).toEqual(['row Overview']);
    });
    expect(document.activeElement).not.toBe(within(nav()).getByRole('link', { name: 'Boards' }));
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

  it('a late answer to a delete moves only who is still on that board', async () => {
    const { user, api: a, router } = await show('/t/demo/board/over');
    const drop = a.deleteBoard.bind(a);
    vi.spyOn(a, 'deleteBoard').mockImplementation(async (...p) => {
      await new Promise((r) => setTimeout(r, 300));
      return drop(...p);
    });
    const at = () => router.state.location.pathname;
    const remove = async (name: string): Promise<void> => {
      const d = await pick(user, name, 'Delete…');
      await user.click(press(d, 'Delete'));
      await user.click(press(d, 'Cancel'));
      await noDialog();
    };
    await remove('Overview');
    await act(() => router.navigate('/t/demo/board/pay'));
    await settle(500);
    expect(names()).not.toContain('Overview');
    expect(at()).toBe('/t/demo/board/pay');

    // Asked for on another page; the user is on the board when the answer comes.
    await act(() => router.navigate('/t/demo/admin'));
    await remove('Payments');
    await act(() => router.navigate('/t/demo/board/pay'));
    await settle(500);
    expect(at()).toBe('/t/demo/boards');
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

describe('unit:board-tree-reveal', () => {
  /** The names of the rows scrolled to the middle, in turn. */
  const scrolls = (): (string | null | undefined)[] => {
    const to: (string | null | undefined)[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
      o?: boolean | ScrollIntoViewOptions,
    ) {
      if (typeof o === 'object' && o.block === 'center')
        to.push(this.querySelector('[id$="-name"]')?.textContent);
    });
    return to;
  };

  it('on load: a board in closed folders, once', async () => {
    const to = scrolls();
    const { queryClient } = await show('/t/demo/board/lag');
    await waitFor(() => {
      expect(to).toEqual(['Lag']);
    });
    await act(() => queryClient.invalidateQueries());
    await settle(50);
    expect(to).toEqual(['Lag']);
  });

  it('on navigation: closed folders, open ones, and none for a page without a board', async () => {
    const to = scrolls();
    const { router } = await show('/t/demo/board/over');
    await act(() => router.navigate('/t/demo/board/topics'));
    await waitFor(() => {
      expect(to).toEqual(['Overview', 'Topics']);
    });
    await act(() => router.navigate('/t/demo/board/lag'));
    await waitFor(() => {
      expect(to).toEqual(['Overview', 'Topics', 'Lag']);
    });
    await act(() => router.navigate('/t/demo/admin'));
    await settle(50);
    expect(to).toHaveLength(3);
  });

  it('a row wholly in view stays where it is; one under a faded edge does not', async () => {
    const to = scrolls();
    const { router } = await show('/t/demo/admin');
    const area = document.querySelector<HTMLElement>('[data-tree-area]');
    if (area === null) throw new Error('no list');
    // Room for four rows of 28 px, with more rows above and below.
    vi.spyOn(area, 'clientHeight', 'get').mockReturnValue(112);
    vi.spyOn(area, 'scrollHeight', 'get').mockReturnValue(400);
    area.getBoundingClientRect = () => new DOMRect(0, 100, 200, 112);
    const go = async (name: string, uid: string, top: number, scrolled: number): Promise<void> => {
      const line = row(name).firstElementChild;
      if (line === null) throw new Error('no row');
      vi.spyOn(line, 'clientHeight', 'get').mockReturnValue(28);
      line.getBoundingClientRect = () => new DOMRect(0, top, 200, 28);
      area.scrollTop = scrolled;
      await act(() => router.navigate(`/t/demo/board/${uid}`));
      await waitFor(() => {
        expect(current()).toEqual([`row ${name}`]);
      });
    };
    await go('Overview', 'over', 140, 56);
    // The first row, with nothing above it: no fade there.
    await go('Payments', 'pay', 100, 0);
    expect(to).toEqual([]);
    // Under the upper fade, under the lower one, and partly below.
    await go('Overview', 'over', 100, 56);
    await go('Payments', 'pay', 184, 56);
    await go('Overview', 'over', 200, 0);
    expect(to).toEqual(['Overview', 'Payments', 'Overview']);
    // The last row, with nothing below it.
    await go('Payments', 'pay', 184, 288);
    expect(to).toHaveLength(3);
  });

  it('a board whose row comes late: scrolled to then, unless the user has gone on', async () => {
    const to = scrolls();
    const { user, router } = await show('/t/demo/board/over');
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await act(() => router.navigate('/t/demo/board/lag'));
    await act(() => router.navigate('/t/demo/admin'));
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await settle(50);
    expect(to).toEqual(['Overview']);
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await act(() => router.navigate('/t/demo/board/carts'));
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await waitFor(() => {
      expect(to).toEqual(['Overview', 'Carts']);
    });
  });
});
