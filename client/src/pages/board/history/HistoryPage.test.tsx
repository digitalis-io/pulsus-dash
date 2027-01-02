/** `unit:board-history-page` (SRF-023): the rows, what opens, what is private, the ways in, and the note of a save. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BoardHistoryApi,
  BoardVersionInfo,
  BoardVersionList,
} from '../../../api/boardHistory';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import { EngineWrapper } from '../../../test/boardTestKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(installResizeObserver);
afterEach(cleanup);

const URL_1 = '/t/demo/board/b-1/history';
const list = () => screen.findByRole('region', { name: 'Versions of the board, newest first' });
const row = (n: number): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-version="${String(n)}"]`);
  if (el === null) throw new Error(`no row of version ${String(n)}`);
  return el;
};
const days = async () =>
  within(await list())
    .getAllByRole('heading', { level: 2 })
    .map((h) => h.textContent);

class WithHistory extends StubApi {
  readonly list = vi.fn<BoardHistoryApi['list']>();
  override boardHistory() {
    return Promise.resolve({ list: this.list } as never);
  }
}
const version = (n: number, more: Partial<BoardVersionInfo> = {}): BoardVersionInfo => ({
  version: n,
  createdAt: new Date(T - (100 - n) * 600_000).toISOString(),
  author: { kind: 'user', id: 'u-ada', name: 'Ada Admin' },
  schemaVersion: 1,
  private: false,
  others: more.private !== true,
  source: 'ui',
  ...more,
});
const answer = (
  items: BoardVersionInfo[],
  more: Partial<BoardVersionList> = {},
  deleted = false,
): BoardVersionList => ({
  board: {
    uid: 'b-1',
    title: 'Service overview',
    version: items[0]?.version ?? 1,
    etag: '1',
    deleted,
  },
  items,
  events: [],
  more: false,
  ...more,
});
function openWith(...pages: (BoardVersionList | ApiError)[]) {
  const api = new WithHistory();
  for (const p of pages)
    api.list.mockImplementationOnce(() =>
      p instanceof ApiError ? Promise.reject(p) : Promise.resolve(p),
    );
  return { ...renderApp(URL_1, { api }), api };
}

describe('unit:board-history-page: the rows', () => {
  it('says who changed what, by day, with the live version on top', async () => {
    renderApp(URL_1);
    expect(await days()).toEqual(['Yesterday', '17 Nov', '14 Nov', '12 Nov', '10 Nov', '8 Nov']);
    expect(row(14)).toHaveTextContent('Changed the query of Request rate');
    expect(row(14)).toHaveTextContent(/Live.*You09:30/);
    expect(row(13)).toHaveTextContent('Added 2 panels: Error ratio, Errors');
    expect(row(13)).toHaveTextContent('for the November release');
    expect(row(13)).not.toHaveTextContent('Live');
    expect(row(7)).toHaveTextContent('Restored version 5');
    expect(row(5)).toHaveTextContent('Imported services-eu.json over the board');
    expect(row(5)).toHaveTextContent('Mina Sato');
    expect(row(3)).toHaveTextContent('The board as it was when it was shared');
    const events = [...document.querySelectorAll('[data-event]')].map((e) => e.textContent);
    expect(events).toEqual([
      'Moved from Platform to SharedBLBen Lindqvist08:05',
      'Brought back into PlatformAAYou18:05',
      'Deleted from PlatformCMCy Moreau17:50',
      'Moved from Personal to PlatformCMCy Moreau09:14',
    ]);
    expect(await list()).toHaveTextContent(
      'Versions 1 and 2 were written in Personal. Only their author can open them.',
    );
  });

  it('has the saves of one person in one row, which opens', async () => {
    const { user } = renderApp(URL_1);
    const all = await list();
    const fold = await within(all).findByRole('button', { name: 'Show the 5 saves' });
    const line = fold.closest('li');
    expect(line).toHaveTextContent('8–12');
    expect(line).toHaveTextContent('Removed 2 panels: CPU usage, Memory in use');
    expect(line).toHaveTextContent('and 3 more, in 5 saves');
    expect(line).toHaveTextContent('08:12 – 08:24');
    expect(document.querySelector('[data-version="12"]')).toBeNull();
    fold.focus();
    await user.keyboard('{Enter}');
    expect(row(12)).toHaveTextContent('Made Request latency a heatmap (was a line chart)');
    expect(row(8)).toHaveTextContent('Removed 2 panels');
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    await user.click(within(all).getByRole('button', { name: 'Hide the 5 saves' }));
    expect(document.querySelector('[data-version="12"]')).toBeNull();
  });

  it('opens what a version changed, and a long note', async () => {
    const message = `Why: ${'because '.repeat(20)}`;
    const changes = {
      items: [
        { what: 'title', did: 'changed', from: 'A', to: 'B' },
        { what: 'variable', did: 'added', name: 'region' },
      ],
      more: 2,
    } as const;
    const { user } = openWith(
      answer([version(3, { changes: structuredClone(changes) as never, message }), version(2)]),
    );
    await list();
    expect(row(3)).not.toHaveTextContent('Added the variable region');
    await user.click(within(row(3)).getByRole('button', { name: 'and 3 more' }));
    expect(row(3)).toHaveTextContent('Added the variable region');
    expect(row(3)).toHaveTextContent('and 2 more');
    await user.click(within(row(3)).getByRole('button', { name: 'Less' }));
    await user.click(within(row(3)).getByRole('button', { name: /^Why: because/ }));
    expect(row(3)).toHaveTextContent('Added the variable region');
  });

  it('a restore with several changes says how many', async () => {
    const items = [
      { what: 'title', did: 'changed', from: 'A', to: 'B' },
      { what: 'variable', did: 'added', name: 'region' },
    ];
    const { user } = openWith(
      answer([
        version(3),
        version(2, { source: 'restore', restoredFrom: 1, changes: { items, more: 0 } as never }),
        version(1),
      ]),
    );
    await list();
    expect(row(1)).toHaveTextContent('Made the board');
    expect(row(3)).toHaveTextContent('Changed the board');
    await user.click(within(row(2)).getByRole('button', { name: '2 changes' }));
    expect(row(2)).toHaveTextContent('Renamed from A to B');
  });

  it('says that saves changed the board back only if all of them tell all', async () => {
    const added = { what: 'panel', did: 'added', id: 'p', name: 'X' } as const;
    const list3 = (more: number, last?: object) =>
      answer([
        version(9),
        version(4, { createdAt: new Date(T - 3_600_000).toISOString(), ...last }),
        version(3, {
          createdAt: new Date(T - 3_610_000).toISOString(),
          changes: { items: [{ ...added, did: 'removed' }], more },
        }),
        version(2, {
          createdAt: new Date(T - 3_620_000).toISOString(),
          changes: { items: [added], more: 0 },
        }),
      ]);
    const known = { changes: { items: [], more: 0 } };
    for (const [pages, text] of [
      [list3(0, known), 'Changed the board and changed it backin 3 saves'],
      [list3(0), 'Changed the boardin 3 saves, 1 of them not known'],
      [list3(4, known), 'Changed the boardand more, in 3 saves'],
      // The version before that one can't be read.
      [
        list3(0, {
          changes: { items: [{ what: 'other', did: 'changed', name: 'unreadable' }], more: 0 },
        }),
        'Changed the boardin 3 saves, 1 of them not known',
      ],
    ] as const) {
      openWith(pages);
      const fold = within(await list()).getByRole('button', { name: 'Show the 3 saves' });
      expect(fold.closest('li')).toHaveTextContent(text);
      cleanup();
    }
  });

  it('never says “only you” of a version that others see', async () => {
    const mine = { private: true };
    openWith(answer([version(3, { ...mine, others: true }), version(2, mine), version(1, mine)]));
    expect(await list()).toHaveTextContent(
      'Versions 1 and 2 were written in Personal. Only you can open them.',
    );
  });

  it('a deleted board has no live version and no way to open it', async () => {
    openWith(answer([version(2), version(1)], {}, true));
    await list();
    expect(row(2)).not.toHaveTextContent('Live');
    expect(screen.queryByRole('button', { name: 'Open board' })).toBeNull();
    expect(screen.getByText('This board is deleted. This is what happened to it.')).toBeVisible();
  });
});

describe('unit:board-history-page: reading', () => {
  it('reads older versions when asked, and again after a failure', async () => {
    const down = new ApiError('unavailable', 'down');
    const { user, api } = openWith(
      answer([version(60), version(51)], { more: true }),
      down,
      answer([version(50), version(49)]),
    );
    const all = await list();
    // Nothing is said of what isn't read yet.
    expect(all).toHaveTextContent('Versions 52 to 59 were written in Personal.');
    await user.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByText('Older versions can’t be read now.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(row(49)).toBeVisible();
    });
    expect(api.list.mock.calls.map((c) => c[1])).toEqual([undefined, 51, 51]);
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    expect(all).toHaveTextContent('Versions 1 to 48 and 52 to 59 were written in Personal.');
  });

  it('after older ones couldn’t be read, Refresh doesn’t call the list old', async () => {
    const { user, api } = openWith(
      answer([version(60)], { more: true }),
      new ApiError('unavailable', 'down'),
    );
    await list();
    await user.click(screen.getByRole('button', { name: 'Show older' }));
    await screen.findByText('Older versions can’t be read now.');
    let give: (l: BoardVersionList) => void = () => undefined;
    api.list.mockImplementationOnce(() => new Promise((done) => (give = done)));
    await user.click(screen.getByRole('button', { name: /^Refresh/ }));
    await waitFor(() => {
      expect(api.list).toHaveBeenCalledTimes(3);
    });
    expect(screen.queryByText('Loading the history…')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^(Try again|Show older)$/ })).toHaveLength(1);
    give(answer([version(61), version(60)], { more: true }));
    await waitFor(() => {
      expect(row(61)).toBeVisible();
    });
  });

  it('a board that isn’t there is told from one that can’t be read', async () => {
    openWith(new ApiError('notFound', 'board not found'));
    expect(await screen.findByText('This board isn’t there, or you can’t see it.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'All boards' })).toHaveAttribute(
      'href',
      expect.stringContaining('/t/demo/boards?'),
    );
    cleanup();
    const { user } = openWith(new ApiError('unavailable', 'down'), answer([version(1)]));
    expect(await screen.findByText('The history can’t be read now.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await list();
  });

  it('Refresh reads it again', async () => {
    const { user } = openWith(answer([version(1)]), answer([version(2), version(1)]));
    await list();
    await user.click(screen.getByRole('button', { name: /^Refresh/ }));
    await waitFor(() => {
      expect(row(2)).toHaveTextContent('Live');
    });
  });

  it('says above the list that it couldn’t be read again, and takes that back', async () => {
    const down = new ApiError('unavailable', 'down');
    const { user } = openWith(
      answer([version(1)], { more: true }),
      down,
      down,
      answer([version(2), version(1)]),
    );
    await list();
    await user.click(screen.getByRole('button', { name: /^Refresh/ }));
    const said = await screen.findByText(
      'The history can’t be read again now. What you see may be old.',
    );
    expect(said.closest('[role="alert"]')).not.toBeNull();
    expect(row(1)).toBeVisible();
    // Older versions would only make it look as if all were well.
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/What you see may be old/)).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(row(2)).toHaveTextContent('Live');
    });
    expect(screen.queryByText(/What you see may be old/)).toBeNull();
    // The button went with the notice: the focus isn't lost.
    expect(await list()).toHaveFocus();
  });

  it('shows nothing of a board that went, or that one may no longer see', async () => {
    const gone = new ApiError('notFound', 'board not found');
    const { user } = openWith(answer([version(1)]), gone);
    await list();
    await user.click(screen.getByRole('button', { name: /^Refresh/ }));
    const said = await screen.findByText('This board isn’t there, or you can’t see it.');
    expect(said.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByRole('region', { name: /^Versions of the board/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open board' })).toBeNull();
    cleanup();
    // Found out by asking for older ones.
    const older = openWith(answer([version(9)], { more: true }), gone);
    await list();
    await older.user.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByText('This board isn’t there, or you can’t see it.')).toBeVisible();
  });

  it('an address below it that isn’t there is no page', async () => {
    renderApp(`${URL_1}/nothing`);
    expect(await screen.findByRole('heading', { name: /not found/i, level: 1 })).toBeVisible();
  });
});

describe('unit:board-history-page: the ways in and the note', () => {
  it('goes from the board to its history and back, with its address', async () => {
    const { user, router } = renderApp('/t/demo/board/b-2?from=now-3h&to=now&refresh=off&var-x=1', {
      wrapper: EngineWrapper,
    });
    await user.click(await screen.findByRole('button', { name: 'History' }));
    await list();
    expect(locationOf(router)).toBe(
      '/t/demo/board/b-2/history?from=now-3h&to=now&refresh=off&var-x=1',
    );
    const way = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    const crumb = await way.findByRole('link', { name: 'Checkout latency' });
    expect(crumb).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Open board' }));
    expect(await screen.findByRole('button', { name: 'Edit board' })).toBeVisible();
    expect(locationOf(router)).toBe('/t/demo/board/b-2?from=now-3h&to=now&refresh=off&var-x=1');
  });

  it('from a list the board opens at its saved time, as from the list itself', async () => {
    const api = new StubApi();
    const b = await api.getBoard('demo', 'b-2');
    const time = { from: 'now-3h', to: 'now' };
    await api.saveBoard('demo', 'b-2', b.etag, { ...b.spec, time });
    const { user, router } = renderApp('/t/demo/boards?from=now-1h&to=now', {
      api,
      wrapper: EngineWrapper,
    });
    for (const back of [
      () => screen.findByRole('button', { name: 'Open board' }),
      async () =>
        within(await screen.findByRole('navigation', { name: 'Breadcrumb' })).findByRole('link', {
          name: 'Checkout latency',
        }),
    ]) {
      const main = within(await screen.findByRole('main'));
      await user.click(await main.findByRole('button', { name: 'Actions for Checkout latency' }));
      await user.click(await screen.findByRole('menuitem', { name: 'History' }));
      await list();
      expect(locationOf(router)).toContain('from=now-1h');
      await user.click(await back());
      await waitFor(() => {
        expect(locationOf(router)).toContain('/board/b-2?from=now-3h');
      });
      await router.navigate('/t/demo/boards?from=now-1h&to=now');
    }
  });

  it('shows at once that the board was renamed or deleted from a list', async () => {
    const { user } = renderApp('/t/demo/board/b-2/history');
    await list();
    const actions = async () =>
      (await screen.findAllByRole('button', { name: /^Actions for (Checkout latency|Till)$/ }))[0];
    await user.click((await actions()) as HTMLElement);
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const field = await screen.findByRole('textbox', { name: /^(Name|Title)/ });
    await user.clear(field);
    await user.type(field, 'Till{Enter}');
    await waitFor(() => {
      expect(row(2)).toHaveTextContent('Renamed from Checkout latency to Till');
    });
    await user.click((await actions()) as HTMLElement);
    await user.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    await user.click(await screen.findByRole('button', { name: /^Delete/ }));
    expect(
      await screen.findByText('This board is deleted. This is what happened to it.'),
    ).toBeVisible();
    expect(row(2)).not.toHaveTextContent('Live');
  });

  it('a note waits while there is nothing to save, and isn’t sent then', async () => {
    const api = new StubApi();
    const save = vi.spyOn(api, 'saveBoard');
    const { user } = renderApp('/t/demo/board/b-2', { api, wrapper: EngineWrapper });
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    const field = () => screen.getByLabelText('What changed? (optional)');
    const time = screen.getByRole('checkbox', { name: /Save current time/ });
    await user.click(time);
    await user.type(field(), 'why');
    await user.click(time);
    expect(field()).toHaveAttribute('data-off');
    await user.keyboard('{Control>}s{/Control}');
    await user.click(time);
    expect(field()).toHaveValue('why');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(save.mock.calls.map((c) => c[4]).filter((m) => m !== undefined)).toEqual(['why']);
  });

  it('a save takes the note along, and the next one starts without', async () => {
    const api = new StubApi();
    const save = vi.spyOn(api, 'saveBoard');
    const { user } = renderApp('/t/demo/board/b-2', { api, wrapper: EngineWrapper });
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    const field = () => screen.getByLabelText<HTMLInputElement>('What changed? (optional)');
    expect(field()).toHaveAttribute('data-off');
    expect(field().maxLength).toBe(500);
    await user.click(screen.getByRole('button', { name: 'Add section' }));
    expect(field()).not.toHaveAttribute('data-off');
    await user.type(field(), '  room for hosts {Enter}');
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(save.mock.calls[0]?.[4]).toBe('room for hosts');
    await user.click(screen.getByRole('button', { name: 'Add section' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(2);
    });
    expect(save.mock.calls[1]).toHaveLength(4);
    const { items } = await (await api.boardHistory()).list('b-2');
    expect(items.map((v) => [v.version, v.message])).toEqual([
      [3, undefined],
      [2, 'room for hosts'],
      [1, undefined],
    ]);
  });

  it('a note goes with the changes that are discarded, and stays over a save that fails', async () => {
    localStorage.setItem('pulsus-dash.stub.failSave', '1');
    const { user } = renderApp('/t/demo/board/b-2', { wrapper: EngineWrapper });
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await user.click(screen.getByRole('button', { name: 'Add section' }));
    const field = () => screen.getByLabelText('What changed? (optional)');
    await user.type(field(), 'hosts{Enter}');
    expect(await screen.findByText(/Could not save/)).toBeVisible();
    expect(field()).toHaveValue('hosts');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    expect(field()).toHaveValue('');
  });
});

describe('unit:stub-board-history', () => {
  it('notes saves, moves and a deletion, and keeps them of a deleted board', async () => {
    const api = new StubApi();
    const f = await api.createFolder('demo', 'Ops', 'root');
    const b = await api.createBoard('demo', { title: 'Hosts', panels: [], sections: [] }, f.uid);
    await api.moveBoard('demo', b.uid, 'root', true);
    const saved = await api.saveBoard(
      'demo',
      b.uid,
      b.etag,
      { ...b.spec, title: 'Machines', tags: ['x'] },
      'new name',
    );
    await api.deleteBoard('demo', b.uid, saved.board.etag);
    const h = await (await api.boardHistory()).list(b.uid);
    expect(h.board).toEqual({
      uid: b.uid,
      title: 'Machines',
      version: 2,
      etag: '2',
      deleted: true,
    });
    expect(h.items[0]).toMatchObject({
      version: 2,
      message: 'new name',
      changes: {
        items: [
          { what: 'title', from: 'Hosts', to: 'Machines' },
          { what: 'tags', did: 'added', n: 1 },
        ],
        more: 0,
      },
    });
    expect(h.events).toMatchObject([
      { kind: 'delete', version: 2, fromArea: 'shared', from: [] },
      { kind: 'move', version: 1, fromArea: 'shared', from: ['Ops'], toArea: 'shared', to: [] },
    ]);
    await expect((await api.boardHistory()).list('nope')).rejects.toMatchObject({
      kind: 'notFound',
    });
  });
});
