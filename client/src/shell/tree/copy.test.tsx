/** `unit:board-copy` and `unit:breadcrumb-folders` (#877 part 3): a copy of a board, and a board's place in the header. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import { api, board, dialog, noDialog, personalApi, pick, show } from '../../test/boardTree';
import { installResizeObserver, resizeOf } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';

beforeEach(() => {
  installResizeObserver();
});

const crumbs = async (): Promise<(string | null)[]> => {
  const nav = await screen.findByRole('navigation', { name: 'Breadcrumb' });
  return within(nav)
    .getAllByRole('listitem')
    .map((x) => x.textContent);
};
const press = (d: HTMLElement, name: string) => within(d).getByRole('button', { name });
const place = async () =>
  within(await screen.findByRole('banner')).findByRole('button', {
    name: 'Move or copy this board',
  });

/** Five levels in Shared, and Personal. */
function deepApi(): StubApi {
  const names = ['one', 'two', 'three', 'four', 'five'];
  localStorage.setItem(
    STUB_FOLDERS_KEY,
    JSON.stringify({
      folders: [
        ...names.map((uid, i) => ({ uid, title: uid, parent: names[i - 1] ?? 'root' })),
        { uid: 'drafts', title: 'Drafts', parent: 'personal' },
      ],
      boards: { deep: 'five', pair: 'two', mine: 'drafts' },
    }),
  );
  return new StubApi(
    seedWith({
      boards: [
        board('deep', 'Deep'),
        board('pair', 'Pair'),
        board('mine', 'Mine'),
        board('top', 'Top'),
      ],
    }),
  );
}

describe('unit:breadcrumb-folders', () => {
  it.each([
    ['top', ['Boards/']],
    ['pair', ['Boards/', 'one/', 'two/']],
    ['deep', ['Boards/', 'one/', '/', 'five/']],
    ['mine', ['Boards/', 'Personal/', 'Drafts/']],
  ])('%s', async (uid, steps) => {
    renderApp(`/t/demo/board/${uid}`, { api: deepApi() });
    await place();
    await waitFor(async () => {
      expect(await crumbs()).toEqual(steps);
    });
  });

  it('a step opens its folder; the folders between are in a menu', async () => {
    const { user, router } = renderApp('/t/demo/board/deep', { api: deepApi() });
    await place();
    await user.click(await screen.findByRole('button', { name: 'More folders' }));
    expect((await screen.findAllByRole('menuitem')).map((x) => x.textContent)).toEqual([
      'two',
      'three',
      'four',
    ]);
    await user.click(screen.getByRole('menuitem', { name: 'three' }));
    expect(await screen.findByRole('table', { name: 'Boards in three' })).toBeInTheDocument();
    expect(router.state.location.search).toContain('folder=three');
  });

  it('gives way to the board’s name: the folders fold into "…", at last with Boards', async () => {
    const { user } = renderApp('/t/demo/board/deep', { api: deepApi() });
    await place();
    await waitFor(async () => {
      expect(await crumbs()).toHaveLength(4);
    });
    const left = screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement;
    const room = (width: number): void => {
      Object.defineProperty(left, 'clientWidth', { configurable: true, value: width });
      act(() => {
        resizeOf(left, width, 56);
      });
    };
    // "Boards /" is hidden then by the style sheet (`e2e:boards-page-folders`).
    room(360);
    expect(await crumbs()).toEqual(['Boards/', '/', 'five/']);
    room(245);
    expect(await crumbs()).toEqual(['Boards/', '/']);
    await user.click(screen.getByRole('button', { name: 'More folders' }));
    expect((await screen.findAllByRole('menuitem')).map((x) => x.textContent)).toEqual([
      'Boards',
      'one',
      'two',
      'three',
      'four',
      'five',
    ]);
    await user.keyboard('{Escape}');
    room(800);
    expect(await crumbs()).toEqual(['Boards/', 'one/', '/', 'five/']);
  });

  it('is "Boards /" until the tree is there, and for a board past its cut', async () => {
    const a = deepApi();
    const read = a.getBoardTree.bind(a);
    vi.spyOn(a, 'getBoardTree').mockImplementation(async (...x) => {
      const tree = await read(...x);
      return { ...tree, boards: tree.boards.filter((b) => b.uid !== 'deep'), truncated: true };
    });
    const { user } = renderApp('/t/demo/board/deep', { api: a });
    const button = await place();
    expect(await crumbs()).toEqual(['Boards/']);
    await user.click(button);
    // It can go somewhere, but where it is nobody knows.
    expect(await screen.findByRole('menuitem', { name: 'Move to…' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Show on the Boards page' })).toBeNull();
  });
});

describe('unit:board-copy', () => {
  it('Move to… from the board itself; the breadcrumb follows', async () => {
    const { user } = renderApp('/t/demo/board/pay', { api: api() });
    await user.click(await place());
    await user.click(await screen.findByRole('menuitem', { name: 'Move to…' }));
    const d = await dialog();
    await user.click(within(d).getByRole('treeitem', { name: 'Kafka' }));
    await user.click(press(d, 'Move'));
    await noDialog();
    await waitFor(async () => {
      expect(await crumbs()).toEqual(['Boards/', 'Infra/', 'Kafka/']);
    });
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Undo' })).toBeVisible();
  });

  it('copies the saved board into the folder chosen, and opens the copy', async () => {
    const a = personalApi();
    const made = vi.spyOn(a, 'createBoard');
    const { user, router } = renderApp('/t/demo/board/lag', { api: a });
    await user.click(await place());
    await user.click(await screen.findByRole('menuitem', { name: 'Make a copy…' }));
    const d = await dialog('Make a copy of “Lag”');
    expect(within(d).getByRole('textbox', { name: 'Name' })).toHaveValue('Lag (copy)');
    // Where the board is, else what is chosen, in either area.
    await user.click(within(d).getByRole('button', { name: /^Infra \/ Kafka Folder/ }));
    await user.click(await screen.findByRole('option', { name: 'Personal / Drafts' }));
    expect(d).toHaveTextContent('Not private yet.');
    const head = await a.getBoard('demo', 'lag');
    await user.click(press(d, 'Make a copy'));
    await waitFor(() => {
      expect(router.state.location.pathname).toMatch(/^\/t\/demo\/board\/b-/);
    });
    expect(made).toHaveBeenCalledTimes(1);
    expect(made).toHaveBeenCalledWith('demo', { ...head.spec, title: 'Lag (copy)' }, 'drafts');
    await waitFor(async () => {
      expect(await crumbs()).toEqual(['Boards/', 'Personal/', 'Drafts/']);
    });
    // The board itself is as it was.
    expect(await a.getBoard('demo', 'lag')).toEqual(head);
  });

  it('from the menu of the tree; it stays open on a refusal, by the field', async () => {
    const { user, api: a } = await show('/t/demo/admin', ['shop']);
    const make = vi
      .spyOn(a, 'createBoard')
      .mockRejectedValueOnce(
        new ApiError('invalid', 'x', {
          fields: [{ pointer: '/title', messageKey: 'board.title.tooLong' }],
        }),
      )
      .mockRejectedValueOnce(
        new ApiError('invalid', 'x', {
          fields: [{ pointer: '/folder', messageKey: 'boards.folder.unknown' }],
        }),
      )
      .mockRejectedValueOnce(new ApiError('network', 'down'));
    const d = await pick(user, 'Carts', 'Make a copy…');
    const go = press(d, 'Make a copy');
    await user.click(go);
    await waitFor(() => {
      expect(within(d).getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription(
        'Use at most 200 characters',
      );
    });
    await user.click(go);
    expect(await within(d).findByText('That folder was deleted meanwhile')).toBeVisible();
    expect(within(d).getByRole('button', { name: /^Shared Folder/ })).toBeVisible();
    await user.click(go);
    expect(await within(d).findByText('The change could not be saved. Try again.')).toBeVisible();
    await act(async () => {
      await user.dblClick(go);
    });
    await noDialog();
    expect(make).toHaveBeenCalledTimes(4);
  });

  it('says who will see a copy that leaves a private Personal', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi({ private: true }));
    const d = await pick(user, 'Mine', 'Make a copy…');
    expect(d).not.toHaveTextContent('will see the copy');
    await user.click(within(d).getByRole('button', { name: /^Personal Folder/ }));
    await user.click(await screen.findByRole('option', { name: 'Shop' }));
    expect(within(d).getByText('Everyone in the organisation will see the copy.')).toBeVisible();
  });
});
