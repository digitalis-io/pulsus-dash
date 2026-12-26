/**
 * The board tree in the menu (#877, plan §4.5): `unit:board-tree-keys`, `unit:board-tree-current`,
 * `unit:board-tree-states`, `unit:folder-dialogs` and `unit:rule-filter-folder`.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import { seedWith } from '../../test/seeds';
import { locationOf, renderApp } from '../../test/renderApp';
import { boardTreeLoader } from '../BoardsNav';
import { writeTreeMemory } from '../boardsNavState';

const f = (uid: string, title: string, parent = 'root') => ({ uid, title, parent });
const spec = (title: string) => ({ title, panels: [], sections: [] });
const board = (uid: string, title: string) => ({
  uid,
  title,
  updatedAt: '2026-11-18T09:30:00.000Z',
  spec: spec(title),
});

/** Infra (Kafka (Lag, Topics), Empty), Shop (Carts); Overview, Payments. */
function api(): StubApi {
  localStorage.setItem(
    STUB_FOLDERS_KEY,
    JSON.stringify({
      folders: [
        f('infra', 'Infra'),
        f('kafka', 'Kafka', 'infra'),
        f('empty', 'Empty one', 'infra'),
        f('shop', 'Shop'),
      ],
      boards: { lag: 'kafka', topics: 'kafka', carts: 'shop' },
    }),
  );
  return new StubApi(
    seedWith({
      boards: [
        board('lag', 'Lag'),
        board('topics', 'Topics'),
        board('carts', 'Carts'),
        board('over', 'Overview'),
        board('pay', 'Payments'),
      ],
    }),
  );
}

const theTree = () => screen.findByRole('tree', { name: 'Boards' });
const row = (name: string) => screen.getByRole('treeitem', { name });
const names = () =>
  screen
    .getAllByRole('treeitem')
    .map((x) => document.getElementById(x.getAttribute('aria-labelledby') ?? '')?.textContent);
const focused = () => {
  const at = document.activeElement?.getAttribute('aria-labelledby') ?? '';
  return document.getElementById(at)?.textContent;
};
const current = () =>
  [...document.querySelectorAll('aside [aria-current="page"]')].map((x) =>
    x.getAttribute('role') === 'treeitem' ? focusName(x) : x.textContent,
  );
const focusName = (x: Element) =>
  `row ${document.getElementById(x.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''}`;
const soft = () => [...document.querySelectorAll('[data-soft]')].map(focusName);

async function show(url: string, folders: string[] = [], a = api()) {
  writeTreeMemory(localStorage, { folders });
  const app = renderApp(url, { api: a });
  await theTree();
  return { ...app, api: a };
}

afterEach(() => {
  boardTreeLoader.reset();
  vi.restoreAllMocks();
});

describe('unit:board-tree-keys', () => {
  it('the markup: levels, positions, one tab stop, a real link in a board', async () => {
    await show('/t/demo/admin?from=now-6h&to=now', ['infra', 'kafka']);
    expect(names()).toEqual([
      'Infra',
      'Empty one',
      'Kafka',
      'Lag',
      'Topics',
      'Shop',
      'Overview',
      'Payments',
    ]);
    const lag = row('Lag');
    expect(lag).toHaveAttribute('aria-level', '3');
    expect(lag).toHaveAttribute('aria-setsize', '2');
    expect(lag).toHaveAttribute('aria-posinset', '1');
    expect(lag).not.toHaveAttribute('aria-expanded');
    expect(row('Kafka')).toHaveAttribute('aria-expanded', 'true');
    expect(row('Shop')).toHaveAttribute('aria-expanded', 'false');
    const link = within(lag).getByRole('link', { name: 'Lag' });
    expect(link.getAttribute('href')).toMatch(/^\/t\/demo\/board\/lag\?from=now-6h&to=now/);
    const stops = () =>
      screen.getAllByRole('treeitem').filter((x) => x.getAttribute('tabindex') === '0');
    expect(stops()).toHaveLength(1);
    act(() => {
      link.focus();
    });
    expect(stops()).toEqual([lag]);
  });

  it('arrows, Home, End, letters and *', async () => {
    const { user } = await show('/t/demo/admin');
    act(() => {
      row('Infra').focus();
    });
    const press = async (key: string, at: string): Promise<void> => {
      await user.keyboard(key);
      expect(focused(), key).toBe(at);
    };
    await press('{ArrowRight}', 'Infra');
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'true');
    await press('{ArrowRight}', 'Empty one');
    await press('{ArrowDown}', 'Kafka');
    await press('{ArrowLeft}', 'Infra');
    await press('{ArrowLeft}', 'Infra');
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'false');
    await press('{End}', 'Payments');
    await press('{ArrowDown}', 'Payments');
    await press('{ArrowUp}', 'Overview');
    await press('{Home}', 'Infra');
    await press('s', 'Shop');
    await press('*', 'Shop');
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'true');
    expect(row('Shop')).toHaveAttribute('aria-expanded', 'true');
    await press('{ArrowLeft}', 'Shop');
    await press('{Enter}', 'Shop');
    expect(row('Shop')).toHaveAttribute('aria-expanded', 'true');
    await press(' ', 'Shop');
    expect(row('Shop')).toHaveAttribute('aria-expanded', 'false');
  });

  it('several letters are one search', async () => {
    const { user } = await show('/t/demo/admin');
    act(() => {
      row('Infra').focus();
    });
    await user.keyboard('pa');
    expect(focused()).toBe('Payments');
  });

  it('Enter opens the board, with a modifier in a tab; keys of the page stay out', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { user, router } = await show('/t/demo/admin?from=now-1h&to=now&refresh=off');
    act(() => {
      row('Overview').focus();
    });
    await user.keyboard('-');
    expect(locationOf(router)).toContain('from=now-1h');
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(open.mock.calls[0]?.[0]).toMatch(/^\/t\/demo\/board\/over\?/);
    expect(router.state.location.pathname).toBe('/t/demo/admin');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/over');
    });
  });

  it('a click opens; with a modifier or the middle button the link keeps its own behaviour', async () => {
    const { user, router } = await show('/t/demo/admin');
    const link = within(row('Overview')).getByRole('link');
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    expect(router.state.location.pathname).toBe('/t/demo/admin');
    await user.click(link);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/over');
    });
  });

  it('F2, Delete, the menu keys and a right click', async () => {
    const { user } = await show('/t/demo/admin');
    act(() => {
      row('Shop').focus();
    });
    await user.keyboard('{F2}');
    expect(await screen.findByRole('dialog', { name: 'Rename folder' })).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(focused()).toBe('Shop');
    });
    await user.keyboard('{Delete}');
    expect(await screen.findByRole('dialog', { name: 'Delete folder' })).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(focused()).toBe('Shop');
    });
    await user.keyboard('{Shift>}{F10}{/Shift}');
    const menu = await screen.findByRole('menu', { name: 'Actions for Shop' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((x) => x.textContent),
    ).toEqual(['New board here', 'New folder here', 'Rename', 'Move to…', 'Delete…']);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(focused()).toBe('Shop');
    });
    fireEvent.contextMenu(within(row('Overview')).getByRole('link'), { clientX: 9, clientY: 9 });
    const other = await screen.findByRole('menu', { name: 'Actions for Overview' });
    expect(
      within(other)
        .getAllByRole('menuitem')
        .map((x) => x.textContent),
    ).toEqual(['Open in new tab', '☆Star', 'Rename', 'Move to…', 'Delete…']);
  });
});

describe('unit:board-tree-current', () => {
  it('marks the board, else Boards and the folder that hides it', async () => {
    const { user, router } = await show('/t/demo/board/lag');
    await waitFor(() => {
      expect(current()).toEqual(['row Lag']);
    });
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByText('Infra', { selector: 'aside *' }));
    expect(current()).toEqual(['Boards']);
    expect(soft()).toEqual(['row Infra']);
    // Another board: its folders open, in one step.
    await act(() => router.navigate('/t/demo/board/carts'));
    await waitFor(() => {
      expect(current()).toEqual(['row Carts']);
    });
    expect(soft()).toEqual([]);
    // Boards closed, then the Boards page.
    await user.click(screen.getByRole('button', { name: 'List of boards' }));
    await waitFor(() => {
      expect(current()).toEqual(['Boards']);
    });
    await user.click(screen.getByRole('button', { name: 'List of boards' }));
    expect(current()).toEqual(['row Carts']);
    await act(() => router.navigate('/t/demo/boards'));
    await waitFor(() => {
      expect(current()).toEqual(['Boards']);
    });
  });

  it('a refetch opens nothing', async () => {
    const { user, queryClient } = await show('/t/demo/board/lag');
    await waitFor(() => {
      expect(current()).toEqual(['row Lag']);
    });
    await user.click(screen.getByText('Infra', { selector: 'aside *' }));
    await act(() => queryClient.invalidateQueries({ queryKey: ['boardTree'] }));
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('unit:board-tree-states', () => {
  it('the menu does not read the board list', async () => {
    const a = api();
    const list = vi.spyOn(a, 'listBoards');
    await show('/t/demo/admin', [], a);
    expect(list).not.toHaveBeenCalled();
  });

  it('a failed chunk and a failed read: one line, Retry loads what is missing', async () => {
    let tries = 0;
    boardTreeLoader.reset(() => {
      tries += 1;
      return tries === 1 ? Promise.reject(new Error('chunk')) : import('./BoardTree');
    });
    const a = api();
    vi.spyOn(a, 'getBoardTree').mockRejectedValueOnce(new ApiError('network', 'x'));
    const { user } = renderApp('/t/demo/admin', { api: a });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav).findByText('Could not load the boards')).toBeVisible();
    await user.click(within(nav).getByRole('button', { name: 'Retry' }));
    await theTree();
    expect(within(nav).queryByText('Could not load the boards')).toBeNull();
  });

  it('a later failure keeps the tree', async () => {
    const a = api();
    await show('/t/demo/admin', [], a);
    const read = vi.spyOn(a, 'getBoardTree').mockRejectedValue(new ApiError('network', 'x'));
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => {
      expect(read).toHaveBeenCalled();
    });
    expect(row('Shop')).toBeVisible();
    act(() => {
      focusManager.setFocused(undefined);
    });
  });

  it('no boards, an empty folder, and a cut list', async () => {
    const none = new StubApi(seedWith({ boards: [] }));
    const { user, view } = renderApp('/t/demo/admin', { api: none });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav).findByText('No boards yet')).toBeVisible();
    await user.click(within(nav).getByRole('button', { name: 'New board' }));
    expect(await screen.findByRole('dialog', { name: 'New board' })).toBeVisible();
    view.unmount();

    const a = api();
    const whole = await a.getBoardTree('demo');
    vi.spyOn(a, 'getBoardTree').mockResolvedValue({ ...whole, truncated: true });
    await show('/t/demo/admin', ['infra', 'empty'], a);
    expect(screen.getByText('Empty')).toBeVisible();
    expect(screen.getByText('Not all boards are shown')).toBeVisible();
  });
});

/** Opens the menu of `name` and presses `item`. */
async function pick(user: ReturnType<typeof renderApp>['user'], name: string, item: string) {
  const [more] = within(row(name)).getAllByRole('button', { name: `Actions for ${name}` });
  if (more === undefined) throw new Error(`no menu for ${name}`);
  await user.click(more);
  await user.click(await screen.findByRole('menuitem', { name: item }));
  return screen.findByRole('dialog');
}

describe('unit:folder-dialogs', () => {
  it('a new folder: a refusal by its field, then the folder has the focus', async () => {
    const { user } = await show('/t/demo/admin');
    const d = await pick(user, 'Infra', 'New folder here');
    expect(d).toHaveTextContent('Boards / Infra');
    const name = within(d).getByRole('textbox', { name: 'Name' });
    await user.type(name, 'kafka{Enter}');
    await waitFor(() => {
      expect(name).toHaveAccessibleDescription('A folder with this name is already here');
    });
    await user.clear(name);
    await user.type(name, 'Redis{Enter}');
    await waitFor(() => {
      expect(focused()).toBe('Redis');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Created “Redis”')).toBeVisible();
  });

  it('delete says what moves where, and sends once', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['infra']);
    const remove = vi.spyOn(a, 'deleteFolder');
    const d = await pick(user, 'Kafka', 'Delete…');
    expect(d).toHaveTextContent(
      'Delete “Kafka”? Its 2 boards move to “Infra”. No board is deleted.',
    );
    await user.dblClick(within(d).getByRole('button', { name: 'Delete folder' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Deleted “Kafka”. 2 boards moved to Infra')).toBeVisible();
    await waitFor(() => {
      expect(focused()).toBe('Infra');
    });
    expect(names()).toEqual([
      'Infra',
      'Empty one',
      'Lag',
      'Topics',
      'Shop',
      'Overview',
      'Payments',
    ]);
  });

  it('a refused delete names the clash; an empty folder; alert rules that keep the name', async () => {
    const a = api();
    await a.createFolder('demo', 'KAFKA', 'root');
    vi.spyOn(a, 'listAlertRules').mockResolvedValue({
      items: [],
      nextCursor: null,
      facets: { linked: 1, standalone: 1 },
    });
    const { user } = await show('/t/demo/admin', ['infra'], a);
    const d = await pick(user, 'Infra', 'Delete…');
    expect(d).toHaveTextContent('Its 2 folders move to “Boards”.');
    expect(await within(d).findByText('2 alert rules keep this folder’s name.')).toBeVisible();
    await user.click(within(d).getByRole('button', { name: 'Delete folder' }));
    expect(await within(d).findByRole('alert')).toHaveTextContent(
      '“Boards” already has a folder “Kafka”. Rename or move one of the two first.',
    );
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(await pick(user, 'Empty one', 'Delete…')).toHaveTextContent(
      'Delete “Empty one”? It is empty. No board is deleted.',
    );
  });

  it('move: impossible targets say why; the keyboard chooses', async () => {
    const { user } = await show('/t/demo/admin', ['infra']);
    const d = await pick(user, 'Kafka', 'Move to…');
    const go = within(d).getByRole('button', { name: 'Move' });
    expect(go).toBeDisabled();
    const at = (name: string | RegExp) => within(d).getByRole('treeitem', { name });
    expect(at('Infra It is here')).toHaveAttribute('aria-disabled', 'true');
    expect(at('Kafka Itself')).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      at('Infra It is here').focus();
    });
    await user.keyboard('{End}');
    expect(at('Shop')).toHaveAttribute('aria-selected', 'true');
    await user.click(go);
    expect(await screen.findByText('Moved “Kafka” to Shop')).toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('a new board goes into the folder it was asked from, and shows in the tree', async () => {
    const { user, router, api: a } = await show('/t/demo/admin');
    const create = vi.spyOn(a, 'createBoard');
    const d = await pick(user, 'Shop', 'New board here');
    expect(within(d).getByRole('button', { name: /Folder/ })).toHaveTextContent('Shop');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Baskets{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toMatch(/^\/t\/demo\/board\/b-/);
    });
    expect(create.mock.calls[0]?.[2]).toBe('shop');
    await waitFor(() => {
      expect(current()).toEqual(['row Baskets']);
    });
  });
});

describe('unit:rule-filter-folder', () => {
  it('a move and a folder rename refetch the rule list’s Board filter', async () => {
    const { user, queryClient } = await show('/t/demo/admin');
    const keys = ['ruleFilterOption', 'ruleFilterOptionValue'];
    const seed = (): void => {
      for (const k of keys) queryClient.setQueryData([k, 'board', 'x'], {});
    };
    const stale = () =>
      keys.map((k) => queryClient.getQueryState([k, 'board', 'x'])?.isInvalidated);
    seed();
    let d = await pick(user, 'Overview', 'Move to…');
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    await user.click(within(d).getByRole('button', { name: 'Move' }));
    await waitFor(() => {
      expect(stale()).toEqual([true, true]);
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    seed();
    d = await pick(user, 'Shop', 'Rename');
    await user.type(within(d).getByRole('textbox'), ' 2{Enter}');
    await waitFor(() => {
      expect(stale()).toEqual([true, true]);
    });
  });
});
