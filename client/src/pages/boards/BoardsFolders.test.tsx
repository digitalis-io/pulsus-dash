/** The Boards page with folders and search (#877 part 3): `unit:boards-page-folders`, `unit:boards-page-sources`. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../../api/StubApi';
import { ApiError, type BoardPage, type BoardTree } from '../../api/types';
import { api, board, dialog, noDialog, personalApi } from '../../test/boardTree';
import { locationOf, renderApp } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';

afterEach(() => {
  vi.restoreAllMocks();
});

const main = async () => within(await screen.findByRole('main'));
const field = async () => (await main()).findByRole('searchbox', { name: 'Search boards' });
/** The rows by their names, once a table called `name` is there. */
async function rows(name: string | RegExp): Promise<(string | null | undefined)[]> {
  const table = await screen.findByRole('table', { name });
  return [...table.querySelectorAll('tbody td:first-child a')].map((a) => a.textContent);
}
const q = (router: ReturnType<typeof renderApp>['router'], key: string) =>
  new URLSearchParams(router.state.location.search).get(key);

describe('unit:boards-page-folders', () => {
  it('shows an area by name, folders first with all the boards in them, and goes into a folder and back', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: api() });
    expect(await rows('Boards in Shared')).toEqual(['Infra', 'Shop', 'Overview', 'Payments']);
    const infra = (await main()).getByRole('row', { name: /^Infra/ });
    expect(infra).toHaveTextContent('Infra2 boards');
    expect((await main()).queryByRole('navigation', { name: 'Folder path' })).toBeNull();

    await user.click(within(infra).getByRole('link', { name: 'Infra' }));
    expect(await rows('Boards in Infra')).toEqual(['Empty one', 'Kafka']);
    expect(q(router, 'folder')).toBe('infra');
    await user.click((await main()).getByRole('link', { name: 'Kafka' }));
    expect(await rows('Boards in Kafka')).toEqual(['Lag', 'Topics']);
    // The path begins with the area.
    const path = (await main()).getByRole('navigation', { name: 'Folder path' });
    expect(
      within(path)
        .getAllByRole('listitem')
        .map((x) => x.textContent),
    ).toEqual(['Shared/', 'Infra/', 'Kafka']);
    await user.click(within(path).getByRole('link', { name: 'Shared' }));
    expect(await rows('Boards in Shared')).toHaveLength(4);
    expect(q(router, 'folder')).toBeNull();
    expect((await main()).queryByText('This folder was deleted. Its boards moved up.')).toBeNull();
  });

  it('tells the areas apart, and says that Personal is not private', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: personalApi() });
    await rows('Boards in Shared');
    expect(await rows('Boards in Shared')).not.toContain('Mine');
    expect((await main()).queryByText(/Not private yet/)).toBeNull();
    await user.click((await main()).getByRole('radio', { name: 'Personal' }));
    expect(await rows('Boards in Personal')).toEqual(['Drafts', 'Mine']);
    expect(q(router, 'folder')).toBe('personal');
    expect((await main()).getByText(/Not private yet/)).toBeVisible();
    await user.click((await main()).getByRole('link', { name: 'Drafts' }));
    expect(await (await main()).findByText('This folder is empty')).toBeVisible();
    expect((await main()).getByRole('navigation', { name: 'Folder path' })).toHaveTextContent(
      'Personal/Drafts',
    );
  });

  it('finds a board by typing anywhere, ↓ and Enter', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: personalApi() });
    await rows('Boards in Shared');
    await user.keyboard('to');
    expect(await field()).toHaveFocus();
    expect(await field()).toHaveValue('to');
    expect(await rows('Boards and folders found')).toEqual(['Topics']);
    const row = (await main()).getByRole('row', { name: /^Topics/ });
    expect(within(row).getByRole('link', { name: 'Shared / Infra / Kafka' })).toBeInTheDocument();
    expect(row.querySelector('mark')).toHaveTextContent('To');
    await user.keyboard('{ArrowDown}');
    expect(within(row).getByRole('link', { name: 'Topics' })).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(await field()).toHaveFocus();
    await waitFor(() => {
      expect(q(router, 'q')).toBe('to');
    });
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/topics');
    });
    // Back shows what was found.
    await router.navigate(-1);
    expect(await rows('Boards and folders found')).toEqual(['Topics']);
    expect(await field()).toHaveValue('to');
  });

  it('searches both areas, folders first and the newest board first; Enter opens the first', async () => {
    const a = personalApi();
    const { user, router } = renderApp('/t/demo/boards?folder=shop', { api: a });
    await rows('Boards in Shop');
    await user.type(await field(), 'A');
    // Kafka and Infra; Lag, Carts, Payments: none is newer, so by name; Drafts is Personal's.
    expect(await rows('Boards and folders found')).toEqual([
      'Drafts',
      'Infra',
      'Kafka',
      'Carts',
      'Lag',
      'Payments',
    ]);
    await user.keyboard('{Escape}');
    expect(await rows('Boards in Shop')).toEqual(['Carts']);
    await user.type(await field(), 'lag{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/lag');
    });
  });

  it('says so when nothing is found, and Back from a folder of the results returns to them', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: api() });
    await rows('Boards in Shared');
    await user.type(await field(), 'zzz');
    expect(await (await main()).findByText('Nothing here is called “zzz”')).toBeVisible();
    await user.clear(await field());
    await user.type(await field(), 'kaf');
    await rows('Boards and folders found');
    await waitFor(() => {
      expect(q(router, 'q')).toBe('kaf');
    });
    await user.click((await main()).getByRole('link', { name: 'Kafka' }));
    expect(await rows('Boards in Kafka')).toEqual(['Lag', 'Topics']);
    expect(await field()).toHaveValue('');
    await router.navigate(-1);
    expect(await rows('Boards and folders found')).toEqual(['Kafka']);
    expect(await field()).toHaveValue('kaf');
  });

  it('leaves the keys of the window alone', async () => {
    const { user, router } = renderApp('/t/demo/boards?from=now-1h&to=now&refresh=off', {
      api: api(),
    });
    await rows('Boards in Shared');
    await user.keyboard('[Minus]');
    await waitFor(() => {
      expect(q(router, 'from')).not.toBe('now-1h');
    });
    expect(await field()).toHaveValue('');
    expect(await field()).not.toHaveFocus();
  });

  it('New board and New folder start in the folder on the page; the new folder takes the focus', async () => {
    const { user } = renderApp('/t/demo/boards?folder=infra', { api: api() });
    await rows('Boards in Infra');
    await user.click((await main()).getByRole('button', { name: 'New folder' }));
    const d = await dialog('New folder');
    expect(within(d).getByRole('button', { name: /^Infra Folder/ })).toBeVisible();
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Redis{Enter}');
    await noDialog();
    await waitFor(async () => {
      expect((await main()).getByRole('link', { name: 'Redis' })).toHaveFocus();
    });
    await user.click((await main()).getByRole('button', { name: 'New board' }));
    expect(
      within(await dialog('New board')).getByRole('button', { name: /^Infra Folder/ }),
    ).toBeVisible();
  });

  it('moves a board from its row, and Undo takes it back', async () => {
    const { user } = renderApp('/t/demo/boards', { api: api() });
    await rows('Boards in Shared');
    await user.click((await main()).getByRole('button', { name: 'Actions for Overview' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to…' }));
    const d = await dialog();
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    await noDialog();
    await waitFor(async () => {
      expect(await rows('Boards in Shared')).toEqual(['Infra', 'Shop', 'Payments']);
    });
    // The row that had the focus is gone: the one in its place has it.
    await waitFor(async () => {
      expect((await main()).getByRole('link', { name: 'Payments' })).toHaveFocus();
    });
    await user.click((await main()).getByRole('button', { name: 'Undo' }));
    await waitFor(async () => {
      expect(await rows('Boards in Shared')).toContain('Overview');
    });
  });

  it('deletes the folder on the page, and shows the one around it', async () => {
    const { user, router } = renderApp('/t/demo/boards?folder=kafka', { api: api() });
    await rows('Boards in Kafka');
    await user.click((await main()).getByRole('button', { name: 'Actions for Kafka' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    await user.click(
      within(await dialog('Delete folder')).getByRole('button', { name: 'Delete folder' }),
    );
    await waitFor(async () => {
      expect(await rows('Boards in Infra')).toEqual(['Empty one', 'Lag', 'Topics']);
    });
    expect(q(router, 'folder')).toBe('infra');
  });

  it('a folder that is no more: the top level, and why', async () => {
    renderApp('/t/demo/boards?folder=nope', { api: api() });
    expect(
      await (await main()).findByText('This folder was deleted. Its boards moved up.'),
    ).toBeVisible();
    expect(await rows('Boards in Shared')).toHaveLength(4);
  });

  it('who may not write has the rows and a menu to look only', async () => {
    const seed = seedWith({ role: 'viewer', boards: [board('lag', 'Lag')] });
    localStorage.setItem(
      STUB_FOLDERS_KEY,
      JSON.stringify({ folders: [{ uid: 'ops', title: 'Ops', parent: 'root' }], boards: {} }),
    );
    const a = new StubApi(seed);
    const session = await a.getSession();
    a.getSession = () => Promise.resolve({ ...session, permissions: ['board.read'] });
    const { user } = renderApp('/t/demo/boards', { api: a });
    expect(await rows('Boards in Shared')).toEqual(['Ops', 'Lag']);
    expect((await main()).queryByRole('button', { name: 'New board' })).toBeNull();
    // Personal is empty and stays so.
    expect((await main()).queryByRole('radio')).toBeNull();
    expect((await main()).queryByRole('button', { name: 'Actions for Ops' })).toBeNull();
    await user.click((await main()).getByRole('button', { name: 'Actions for Lag' }));
    const items = (await screen.findAllByRole('menuitem')).map((x) => x.textContent);
    expect(items).toEqual(['Open in new tab', '☆Star']);
  });
});

/** `n` boards in folder `big`; the reads are cut as the server cuts them. */
function bigApi(n: number): StubApi {
  const all = Array.from({ length: n }, (_, i) => ({
    uid: `m-${String(i)}`,
    title: `Board ${String(i).padStart(4, '0')}`,
  }));
  class Big extends StubApi {
    readonly asked: string[] = [];
    override getBoardTree(): Promise<BoardTree> {
      return Promise.resolve({
        folders: [{ uid: 'big', title: 'Big', parent: 'root' }],
        boards: all.slice(0, 2000).map((b) => ({ ...b, folder: 'big' })),
        truncated: n > 2000,
      });
    }
    override listBoards(
      _tenant: string,
      _signal?: AbortSignal,
      f?: { readonly q?: string },
    ): Promise<BoardPage> {
      const want = f?.q?.toLowerCase() ?? '';
      if (want !== '') this.asked.push(want);
      const items = all.filter((b) => b.title.toLowerCase().includes(want));
      return Promise.resolve({
        // The newest are the first.
        items: items.slice(0, 1000).map((b, i) => ({
          ...b,
          version: 1,
          updatedAt: new Date(Date.UTC(2026, 10, 18) - i * 60_000).toISOString(),
          updatedBy: 'Ada Admin',
          tags: [],
        })),
        truncated: items.length > 1000,
        applied: {},
        tagsStale: 0,
      });
    }
  }
  return new Big();
}

describe('unit:boards-page-sources', () => {
  it('1,001 boards: a folder lists each, and one past the list has no date and is found', async () => {
    const { user } = renderApp('/t/demo/boards?folder=big', { api: bigApi(1001) });
    expect(await rows('Boards in Big')).toHaveLength(1001);
    await waitFor(async () => {
      expect((await main()).getByRole('row', { name: /^Board 0999/ })).toHaveTextContent('Ada');
    });
    const last = (await main()).getByRole('row', { name: /^Board 1000/ });
    expect(last).not.toHaveTextContent('Ada');
    expect((await main()).queryByText(/Not all boards are shown/)).toBeNull();
    await user.click(await field());
    fireEvent.change(await field(), { target: { value: 'board 1000' } });
    await waitFor(async () => {
      expect(await rows('Boards and folders found')).toEqual(['Board 1000']);
    });
  });

  it('2,001 boards: says that some are missing, and the server finds the one that is', async () => {
    const a = bigApi(2001);
    renderApp('/t/demo/boards', { api: a });
    expect(await rows('Boards in Shared')).toEqual(['Big']);
    // How many a cut tree doesn't say.
    expect((await main()).getByRole('row', { name: /^Big/ })).not.toHaveTextContent('boards');
    expect(
      (await main()).getByText('Not all boards are shown. Search finds every board.'),
    ).toBeVisible();
    fireEvent.change(await field(), { target: { value: 'board 2000' } });
    await waitFor(async () => {
      expect(await rows('Boards and folders found')).toEqual(['Board 2000']);
    });
    const row = (await main()).getByRole('row', { name: /^Board 2000/ });
    expect(within(row).getAllByRole('cell')[1]).toHaveTextContent('—');
    fireEvent.change(await field(), { target: { value: 'board' } });
    expect(
      await (await main()).findByText('Showing the 1,000 newest matches. Type more to narrow it.'),
    ).toBeVisible();
  });

  it('without the tree: the boards as they come, and Retry brings the folders', async () => {
    const a = api();
    const read = a.getBoardTree.bind(a);
    let down = true;
    a.getBoardTree = (...x) =>
      down ? Promise.reject(new ApiError('network', 'down')) : read(...x);
    const { user } = renderApp('/t/demo/boards', { api: a });
    expect(await rows('All boards')).toHaveLength(5);
    expect((await main()).getByRole('alert')).toHaveTextContent('Could not load the folders.');
    await user.click((await main()).getByRole('button', { name: 'Actions for Lag' }));
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Move to…' })).toBeNull();
    await user.keyboard('{Escape}');
    down = false;
    await user.click((await main()).getByRole('button', { name: 'Retry' }));
    expect(await rows('Boards in Shared')).toEqual(['Infra', 'Shop', 'Overview', 'Payments']);
  });

  it('without the list: the rows without dates, and Retry brings them', async () => {
    const a = api();
    const read = a.listBoards.bind(a);
    let down = true;
    a.listBoards = (...x) => (down ? Promise.reject(new ApiError('network', 'down')) : read(...x));
    const { user } = renderApp('/t/demo/boards', { api: a });
    expect(await rows('Boards in Shared')).toHaveLength(4);
    expect(await (await main()).findByRole('alert')).toHaveTextContent(
      'Could not load when the boards were updated.',
    );
    expect((await main()).getByRole('row', { name: /^Overview/ })).not.toHaveTextContent('Ada');
    down = false;
    await user.click((await main()).getByRole('button', { name: 'Retry' }));
    await waitFor(async () => {
      expect((await main()).getByRole('row', { name: /^Overview/ })).toHaveTextContent('2026');
    });
  });

  it('without either: a failure and Retry', async () => {
    const a = api();
    const [t, l] = [a.getBoardTree.bind(a), a.listBoards.bind(a)];
    let down = true;
    const no = () => Promise.reject(new ApiError('network', 'down'));
    a.getBoardTree = (...x) => (down ? no() : t(...x));
    a.listBoards = (...x) => (down ? no() : l(...x));
    const { user } = renderApp('/t/demo/boards', { api: a });
    expect(await (await main()).findByText('Could not load the boards')).toBeVisible();
    down = false;
    await user.click((await main()).getByRole('button', { name: 'Retry' }));
    expect(await rows('Boards in Shared')).toHaveLength(4);
  });

  it('a tag finds its boards at once', async () => {
    const a = new StubApi(
      seedWith({
        boards: [
          board('lag', 'Lag'),
          {
            ...board('x', 'Basket'),
            spec: { title: 'Basket', tags: ['shop'], panels: [], sections: [] },
          },
        ],
      }),
    );
    const asked = vi.spyOn(a, 'listBoards');
    const { router } = renderApp('/t/demo/boards?q=shop', { api: a });
    expect(await rows('Boards and folders found')).toEqual(['Basket']);
    // All is here: the server isn't asked again.
    expect(asked).toHaveBeenCalledTimes(1);
    expect(locationOf(router)).toContain('q=shop');
  });
});
