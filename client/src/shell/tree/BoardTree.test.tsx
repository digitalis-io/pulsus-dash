/**
 * The board tree in the menu (#877, plan §4.5): `unit:board-tree-keys`, `unit:board-tree-current`,
 * `unit:board-tree-states`, `unit:folder-dialogs` and `unit:rule-filter-folder`.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import { seedWith } from '../../test/seeds';
import { locationOf, renderApp } from '../../test/renderApp';
import {
  api,
  current,
  dialog,
  focused,
  names,
  pick,
  row,
  show,
  soft,
  theTree,
} from '../../test/boardTree';
import { boardTreeLoader } from '../BoardsNav';

afterEach(() => {
  boardTreeLoader.reset();
  vi.restoreAllMocks();
});

describe('unit:board-tree-keys', () => {
  it('the markup: levels, positions, one tab stop, a real link in a board', async () => {
    await show('/t/demo/admin?from=now-6h&to=now', ['infra', 'kafka']);
    expect(names()).toEqual([
      'Shared',
      'Infra',
      'Empty one',
      'Kafka',
      'Lag',
      'Topics',
      'Shop',
      'Overview',
      'Payments',
      'Personal',
    ]);
    const lag = row('Lag');
    expect(lag).toHaveAttribute('aria-level', '4');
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
    await press('{End}', 'Personal');
    await press('{ArrowDown}', 'Personal');
    await press('{ArrowUp}', 'Payments');
    await press('{Home}', 'Shared');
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

  it('a space while a name is typed is part of it; later it presses the row', async () => {
    const a = api();
    await a.createFolder('demo', 'Shop two', 'root');
    const { user } = await show('/t/demo/admin', [], a);
    act(() => {
      row('Infra').focus();
    });
    await user.keyboard('shop t');
    expect(focused()).toBe('Shop two');
    expect(row('Shop')).toHaveAttribute('aria-expanded', 'false');
    await new Promise((r) => setTimeout(r, 750));
    await user.keyboard(' ');
    expect(row('Shop two')).toHaveAttribute('aria-expanded', 'true');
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
    expect(await dialog('Rename folder')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(focused()).toBe('Shop');
    });
    await user.keyboard('{Delete}');
    expect(await dialog('Delete folder')).toBeVisible();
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
    ).toEqual([
      'New board here',
      'New folder here',
      'Import dashboards here…',
      'Show on the Boards page',
      'Rename',
      'Move to…',
      'Delete…',
    ]);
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
    ).toEqual([
      'Open in new tab',
      '☆Star',
      'History',
      'Rename',
      'Move to…',
      'Make a copy…',
      'Delete…',
    ]);
  });
});

describe('unit:board-tree-hint', () => {
  it('the full path shows at once, and moves with the pointer from row to row', async () => {
    await show('/t/demo/admin', ['infra', 'kafka']);
    const over = (name: string) =>
      fireEvent.pointerOver(within(row(name)).getByRole('link', { name }), {
        pointerType: 'mouse',
      });
    // No waiting in between: nothing here is timed.
    over('Lag');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Infra / Kafka / Lag');
    over('Topics');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Infra / Kafka / Topics');
    fireEvent.pointerLeave(await theTree());
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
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
    expect(await within(nav).findByText('Could not load boards')).toBeVisible();
    await user.click(within(nav).getByRole('button', { name: 'Retry' }));
    await theTree();
    expect(within(nav).queryByText('Could not load boards')).toBeNull();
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
    expect(await dialog('New board')).toBeVisible();
    view.unmount();

    const a = api();
    const whole = await a.getBoardTree('demo');
    vi.spyOn(a, 'getBoardTree').mockResolvedValue({ ...whole, truncated: true });
    await show('/t/demo/admin', ['infra', 'empty'], a);
    expect(screen.getByText('Empty')).toBeVisible();
    expect(screen.getByText('Not all boards are shown.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Search all boards' })).toBeVisible();
  });
});

describe('unit:folder-dialogs', () => {
  it('a new folder: a refusal by its field, then the folder has the focus', async () => {
    const { user } = await show('/t/demo/admin');
    const d = await pick(user, 'Infra', 'New folder here');
    expect(within(d).getByRole('button', { name: /Folder/ })).toHaveTextContent('Infra');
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
      'Shared',
      'Infra',
      'Empty one',
      'Lag',
      'Topics',
      'Shop',
      'Overview',
      'Payments',
      'Personal',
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
    expect(d).toHaveTextContent('Its 2 folders move to “Shared”.');
    expect(await within(d).findByText('2 alert rules keep this folder’s name.')).toBeVisible();
    await user.click(within(d).getByRole('button', { name: 'Delete folder' }));
    await waitFor(() => {
      expect(document.activeElement).toHaveTextContent(
        '“Shared” already has a folder “Kafka”. Rename or move one of the two first.',
      );
    });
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
    await user.keyboard('{End}{ArrowUp}');
    expect(at('Shop')).toHaveAttribute('aria-selected', 'true');
    expect(go).toBeEnabled();
    await user.keyboard('{Enter}');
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
  it('a move and a rename, of a board or a folder, refetch the rule list’s Board filter', async () => {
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
    d = await pick(user, 'Payments', 'Rename');
    await user.type(within(d).getByRole('textbox'), ' 2{Enter}');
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
