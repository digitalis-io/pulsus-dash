/**
 * `unit:boards-page-sources` (#877 part 3): the search says only what it knows: the server is always asked
 * too, "Nothing here" waits for every answer, and an answer goes with its question.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError, type BoardPage } from '../../api/types';
import { createQueryClient } from '../../app/queryClient';
import { api, board, dialog, noDialog, settle } from '../../test/boardTree';
import { renderApp } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';

afterEach(() => {
  vi.restoreAllMocks();
});

const main = async () => within(await screen.findByRole('main'));
const field = async () => (await main()).findByRole('searchbox', { name: 'Search boards' });
async function rows(name = 'Boards and folders found'): Promise<(string | null)[]> {
  const table = await screen.findByRole('table', { name });
  return [...table.querySelectorAll('tbody td:first-child a')].map((a) => a.textContent);
}
const nothing = async () => (await main()).queryByText(/^(Nothing here|No board|Nothing found)/);
const q = (router: ReturnType<typeof renderApp>['router']) =>
  new URLSearchParams(router.state.location.search).get('q');
type Read = Parameters<StubApi['listBoards']>;
const tagged = (): StubApi =>
  new StubApi(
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

describe('unit:boards-page-sources, a search', () => {
  it('finds a board that someone made since the page was opened', async () => {
    const a = api();
    const { user } = renderApp('/t/demo/boards', { api: a });
    await rows('Boards in Shared');
    // Another person's: nothing here hears of it.
    await a.createBoard('demo', { title: 'Zebra', panels: [], sections: [] });
    await user.type(await field(), 'zeb');
    await waitFor(async () => {
      expect(await rows()).toEqual(['Zebra']);
    });
  });

  it('answers from what is here while the server is asked', async () => {
    const a = api();
    const read = a.listBoards.bind(a);
    a.listBoards = (...x: Read) =>
      x[2]?.q === undefined ? read(...x) : new Promise<BoardPage>(() => undefined);
    const { user } = renderApp('/t/demo/boards', { api: a });
    await rows('Boards in Shared');
    await user.type(await field(), 'lag');
    expect(await rows()).toEqual(['Lag']);
    // Nor is it said that there is nothing before the server has.
    await user.type(await field(), 'zzz');
    expect(await (await main()).findByText('Searching…')).toBeVisible();
    await settle(400);
    expect(await nothing()).toBeNull();
  });

  it('a list that is still on its way is not an answer', async () => {
    const a = tagged();
    const read = a.listBoards.bind(a);
    let come = (): void => undefined;
    const gate = new Promise<void>((r) => {
      come = r;
    });
    a.listBoards = async (...x: Read) => {
      await gate;
      return read(...x);
    };
    renderApp('/t/demo/boards?q=shop', { api: a });
    expect(await (await main()).findByText('Searching…')).toBeVisible();
    expect(await nothing()).toBeNull();
    come();
    expect(await rows()).toEqual(['Basket']);
  });

  it('when the server can’t be asked and nothing is here, it doesn’t say that there is nothing', async () => {
    const a = api();
    const read = a.listBoards.bind(a);
    a.listBoards = (...x: Read) =>
      x[2]?.q === undefined ? read(...x) : Promise.reject(new ApiError('network', 'down'));
    const { user } = renderApp('/t/demo/boards', { api: a });
    await rows('Boards in Shared');
    await user.type(await field(), 'zzz');
    expect(await (await main()).findByText('The search did not reach every board.')).toBeVisible();
    expect(await nothing()).toBeNull();
  });

  it('without the folders it speaks of boards only', async () => {
    const a = api();
    a.getBoardTree = () => Promise.reject(new ApiError('network', 'down'));
    renderApp('/t/demo/boards?q=zzz', { api: a });
    expect(await (await main()).findByText('No board is called “zzz”')).toBeVisible();
  });

  it('a board that is deleted leaves the results', async () => {
    const a = tagged();
    const read = a.listBoards.bind(a);
    // The server gets to know the tags of all boards in the meantime.
    let stale = 1;
    const queryClient = createQueryClient();
    a.listBoards = async (...x: Read) => ({ ...(await read(...x)), tagsStale: stale });
    const { user } = renderApp('/t/demo/boards?q=shop', { api: a, queryClient });
    expect(await rows()).toEqual(['Basket']);
    await settle();
    stale = 0;
    await act(() => queryClient.invalidateQueries({ queryKey: ['boards', 'demo'], exact: true }));
    await user.click((await main()).getByRole('button', { name: 'Actions for Basket' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    await user.click(within(await dialog()).getByRole('button', { name: 'Delete' }));
    await noDialog();
    expect(await (await main()).findByText('Nothing here is called “shop”')).toBeVisible();
  });
});

describe('unit:boards-page-folders, the search in the address', () => {
  it('has it also when Enter comes at once, for Back', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: api() });
    await rows('Boards in Shared');
    await user.type(await field(), 'lag{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/lag');
    });
    await router.navigate(-1);
    expect(await rows()).toEqual(['Lag']);
    expect(await field()).toHaveValue('lag');
  });

  it('and when the row is opened by ↓ and Enter, or a press', async () => {
    const { user, router } = renderApp('/t/demo/boards', { api: api() });
    await rows('Boards in Shared');
    await user.type(await field(), 'lag');
    await rows();
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/lag');
    });
    await router.navigate(-1);
    expect(await field()).toHaveValue('lag');
  });

  it('another change of the address keeps what is being typed', async () => {
    const { user, router } = renderApp('/t/demo/boards?from=now-1h&to=now', { api: api() });
    await rows('Boards in Shared');
    await user.type(await field(), 'la');
    await router.navigate('/t/demo/boards?from=now-6h&to=now', { replace: true });
    await user.type(await field(), 'g');
    expect(await field()).toHaveValue('lag');
    await waitFor(() => {
      expect(q(router)).toBe('lag');
    });
    expect(router.state.location.search).toContain('now-6h');
    // Another folder is another matter.
    await user.clear(await field());
    await waitFor(() => {
      expect(q(router)).toBeNull();
    });
    await user.type(await field(), 'x');
    await router.navigate('/t/demo/boards?folder=infra&from=now-6h&to=now');
    expect(await rows('Boards in Infra')).toHaveLength(2);
    expect(await field()).toHaveValue('');
  });
});
