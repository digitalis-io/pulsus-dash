/** The filter field of the board tree (#877 part 2): `unit:tree-filter`, in the menu and in Move to…. */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../../api/StubApi';
import {
  api,
  board,
  current,
  focused,
  names,
  noDialog,
  personalApi,
  pick,
  row,
  settle,
  show,
} from '../../test/boardTree';
import { seedWith } from '../../test/seeds';
import { readTreeMemory, TREE_KEY } from '../boardsNavState';
import { boardTreeLoader } from '../BoardsNav';

afterEach(() => {
  boardTreeLoader.reset();
  vi.restoreAllMocks();
});

type User = Awaited<ReturnType<typeof show>>['user'];
const nav = () => screen.getByRole('navigation', { name: 'Main' });
const button = () => within(nav()).getByRole('button', { name: 'Filter boards' });
const field = () => within(nav()).getByRole('searchbox', { name: 'Filter boards' });
const filter = async (user: User, text: string): Promise<void> => {
  await user.click(button());
  await user.type(field(), text);
};
const said = () => nav().querySelector('[data-tree-filter] [role="status"]')?.textContent;

describe('unit:tree-filter (the menu)', () => {
  it('finds boards in closed folders, shows the part that matched, and says how many', async () => {
    const { user } = await show('/t/demo/admin');
    await filter(user, 'LA');
    expect(names()).toEqual(['Shared', 'Infra', 'Kafka', 'Lag', 'Personal']);
    expect(row('Lag').querySelector('mark')).toHaveTextContent('La');
    expect(row('Lag').getAttribute('aria-level')).toBe('4');
    await waitFor(() => {
      expect(said()).toBe('1 found');
    });
    await user.type(field(), 'zzz');
    expect(names()).toEqual(['Shared', 'Personal']);
    expect(within(nav()).getAllByText('No matches')).toHaveLength(2);
    await waitFor(() => {
      expect(said()).toBe('Nothing found');
    });
  });

  it('Escape: the open folders are as before, and the focus is on the button', async () => {
    const { user } = await show('/t/demo/admin', ['shop']);
    const before = names();
    const kept = localStorage.getItem(TREE_KEY);
    await filter(user, 'a');
    await user.click(row('Infra').querySelector('[data-tree-row]') ?? row('Infra'));
    expect(localStorage.getItem(TREE_KEY)).toBe(kept);
    await user.click(field());
    await user.keyboard('{Escape}');
    // The folder closed among the matches is on its way.
    await waitFor(() => {
      expect(names()).toEqual(before);
    });
    expect(within(nav()).queryByRole('searchbox')).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('↓ goes to the first match, ↑ from the first row back; Escape there keeps the row', async () => {
    const { user } = await show('/t/demo/admin');
    await filter(user, 'top');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Topics');
    await user.keyboard('{Home}{ArrowUp}');
    expect(field()).toHaveFocus();
    await user.keyboard('{ArrowDown}{Escape}');
    expect(names()).not.toContain('Topics');
    // Its folder is closed again: the nearest row around it.
    expect(focused()).toBe('Infra');
  });

  it('Enter opens the first match; it stays marked in the matches, and in the tree after them', async () => {
    const { user, router } = await show('/t/demo/admin');
    await filter(user, 'lag');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/lag');
    });
    expect(field()).toHaveValue('lag');
    await waitFor(() => {
      expect(current()).toEqual(['row Lag']);
    });
    await user.clear(field());
    await user.type(field(), 'cart');
    await waitFor(() => {
      expect(current()).toEqual(['Boards']);
    });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(current()).toEqual(['row Lag']);
    });
  });

  it('keys of the field stay in it; left empty, it closes', async () => {
    const { user } = await show('/t/demo/admin');
    await user.click(button());
    expect(field()).toHaveFocus();
    await user.keyboard('-=');
    expect(field()).toHaveValue('-=');
    await user.clear(field());
    act(() => {
      row('Shared').focus();
    });
    expect(within(nav()).queryByRole('searchbox')).toBeNull();
  });

  it('shows the tree while Boards is closed, which stays so; it is gone with the menu', async () => {
    const { user } = await show('/t/demo/admin');
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await user.click(button());
    expect(screen.getByRole('tree', { name: 'Boards' })).toBeInTheDocument();
    await user.type(field(), 'lag');
    expect(names()).toContain('Lag');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('tree', { name: 'Boards' })).toBeNull();
    });
    expect(readTreeMemory(localStorage).open).toBe(false);
    await user.click(within(nav()).getByRole('button', { name: 'List of boards' }));
    await user.click(button());
    await user.type(field(), 'lag');
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    await settle(400);
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(within(nav()).queryByRole('searchbox')).toBeNull();
    expect(names()).toContain('Overview');
  });

  it('a tree that is read again keeps what was opened and closed among the matches', async () => {
    const { user, api: a } = await show('/t/demo/admin');
    await filter(user, 'a');
    const infra = () => row('Infra').querySelector('[data-tree-row]') ?? row('Infra');
    await user.click(infra());
    await a.createFolder('demo', 'Alpha', 'root');
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(names()).toContain('Alpha');
    });
    expect(row('Infra')).toHaveAttribute('aria-expanded', 'false');
  });

  it('each new query starts at the top; without the filter the list is where it was', async () => {
    const { user } = await show('/t/demo/admin');
    const list = () => document.querySelector('[data-tree-area]') ?? document.body;
    list().scrollTop = 70;
    await filter(user, 'a');
    expect(list().scrollTop).toBe(0);
    list().scrollTop = 30;
    await user.type(field(), 'g');
    expect(list().scrollTop).toBe(0);
    await user.keyboard('{Escape}');
    expect(list().scrollTop).toBe(70);
  });

  it('a move from the matches asks about all of a folder, not what is found of it', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    await filter(user, 'lag');
    const d = await pick(user, 'Infra', 'Delete…');
    expect(d).toHaveTextContent('Its 2 folders move to “Shared”.');
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await noDialog();
    expect(field()).toHaveValue('lag');
  });
});

describe('unit:tree-filter (Move to…)', () => {
  const many = (): StubApi => {
    localStorage.setItem(
      STUB_FOLDERS_KEY,
      JSON.stringify({
        folders: [
          ...Array.from({ length: 12 }, (_, i) => ({
            uid: `t${String(i)}`,
            title: `Team ${String(i)}`,
            parent: 'root',
          })),
          { uid: 'kafka', title: 'Kafka', parent: 't3' },
        ],
        boards: {},
      }),
    );
    return new StubApi(seedWith({ boards: [board('over', 'Overview')] }));
  };

  it('with many folders: type, Enter chooses the first match, Enter moves', async () => {
    const a = many();
    const { user } = await show('/t/demo/admin', [], a);
    const sent = vi.spyOn(a, 'moveBoard');
    const d = await pick(user, 'Overview', 'Move to…');
    const input = within(d).getByRole('searchbox', { name: 'Filter folders' });
    await user.type(input, 'kaf');
    expect(
      within(d)
        .getAllByRole('treeitem')
        .map((x) => x.textContent.trim()),
    ).toEqual(['Shared It is here', 'Team 3', 'Kafka']);
    await user.keyboard('{Enter}');
    expect(sent).not.toHaveBeenCalled();
    expect(within(d).getByRole('treeitem', { name: 'Kafka' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await noDialog();
    expect(sent.mock.calls[0]?.slice(1, 3)).toEqual(['over', 'kafka']);
  });

  it('↓ on the row that has the tab stop already goes there, and leaves nothing behind', async () => {
    const { user } = await show('/t/demo/admin', [], many());
    const d = await pick(user, 'Overview', 'Move to…');
    const input = within(d).getByRole('searchbox', { name: 'Filter folders' });
    await user.click(input);
    await user.keyboard('{ArrowDown}');
    expect(within(d).getByRole('treeitem', { name: /^Shared/ })).toHaveFocus();
    await user.click(input);
    await user.keyboard('kafka');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('kafka');
  });

  it('what was chosen before is not moved to unseen; Escape clears the text first', async () => {
    const { user } = await show('/t/demo/admin', [], many());
    const d = await pick(user, 'Overview', 'Move to…');
    await user.click(within(d).getByRole('treeitem', { name: 'Team 5' }));
    const input = within(d).getByRole('searchbox', { name: 'Filter folders' });
    await user.type(input, 'kaf');
    expect(within(d).getByRole('button', { name: 'Move' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(within(d).getAllByRole('treeitem')).toHaveLength(15);
  });

  it('with few folders there is no field', async () => {
    const { user } = await show('/t/demo/admin', [], api());
    const d = await pick(user, 'Overview', 'Move to…');
    expect(within(d).queryByRole('searchbox')).toBeNull();
  });
});
