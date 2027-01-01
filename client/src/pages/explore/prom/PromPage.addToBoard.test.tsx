// unit:add-to-board: from Save to a panel on a board, by hand and by keys (SRF-082, IA-029).
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StubApi } from '../../../api/StubApi';
import { ApiError, type BoardSpec } from '../../../api/types';
import { dialog, noDialog, personalApi } from '../../../test/boardTree';
import { ready, url } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const Q = 'sum by (route) (rate(http_requests_total[5m]))';
type User = ReturnType<typeof userEvent.setup>;

/** `runs`: it has a result. */
async function open(o: { api?: StubApi; q?: string; extra?: string; permissions?: string[] } = {}) {
  const api = o.api ?? personalApi();
  if (o.permissions !== undefined) {
    const read = api.getSession.bind(api);
    const permissions = o.permissions;
    vi.spyOn(api, 'getSession').mockImplementation(async (...a) => ({
      ...(await read(...a)),
      permissions,
    }));
  }
  const app = renderApp(url(o.q ?? Q, o.extra ?? ''), { api });
  await ready();
  act(() => {
    resizeAll(1000, 240);
  });
  await screen.findByRole('table');
  return { ...app, api };
}

const saveMenu = async (user: User) => {
  await user.click(await screen.findByRole('button', { name: 'Save' }));
  return screen.findByRole('menu', { name: 'Save' });
};
async function openDialog(user: User): Promise<HTMLElement> {
  const menu = await saveMenu(user);
  await user.click(within(menu).getByRole('menuitem', { name: 'Add to a board' }));
  const d = await dialog('Add to a board');
  await within(d).findByRole('tree', { name: 'Board' });
  return d;
}
const shown = (d: HTMLElement) =>
  within(d)
    .getAllByRole('treeitem')
    .map((r) => r.textContent.trim());
const done = () => document.querySelector('[data-added]')?.textContent;
const add = (d: HTMLElement) => within(d).getByRole('button', { name: 'Add' });
const spec = async (api: StubApi, uid: string): Promise<BoardSpec> =>
  (await api.getBoard('demo', uid)).spec;

describe('unit:add-to-board from the page', () => {
  it('finds a board by name, puts the panel there and says so, by keys alone', async () => {
    const { user, api, router } = await open({ extra: '&f=series%3D0' });
    const d = await openDialog(user);
    expect(shown(d)).toEqual([
      'Shared',
      'Infra',
      'Kafka',
      'Lag',
      'Topics',
      'Shop',
      'Carts',
      'Overview',
      'Payments',
      'Personal',
      'Mine',
    ]);
    const search = within(d).getByRole('searchbox', { name: 'Find a board' });
    expect(document.activeElement).toBe(search);
    await user.keyboard('lag');
    expect(shown(d)).toEqual(['Shared', 'Infra', 'Kafka', 'Lag']);
    await user.keyboard('{Enter}');
    expect(within(d).getByRole('treeitem', { name: /Lag/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.keyboard('{Enter}');
    await noDialog();
    const link = await screen.findByRole('link', { name: 'Open Lag' });
    expect(done()).toContain('Added to Infra / Kafka / Lag.');
    // The next key opens it, with the time that the page has.
    await waitFor(() => {
      expect(document.activeElement).toBe(link);
    });
    expect(link.getAttribute('href')).toMatch(/^\/t\/demo\/board\/lag\?from=.*&to=/);
    expect(link.getAttribute('href')).not.toContain('f=');
    const { panels } = await spec(api, 'lag');
    expect(panels).toHaveLength(1);
    expect(panels[0]).toMatchObject({
      title: 'http_requests_total by route',
      query: {
        lang: 'promql',
        text: 'sum by (route) (rate(http_requests_total{series="0"}[5m]))',
      },
      vis: { kind: 'line', unit: { id: 'perSecond' } },
    });
    expect(router.state.location.pathname).toBe('/t/demo/query/promql');
  });

  it('the title can be changed, and another query takes the words away', async () => {
    const { user, api, router } = await open();
    const d = await openDialog(user);
    await user.click(within(d).getByRole('treeitem', { name: 'Overview' }));
    const title = within(d).getByRole('textbox', { name: 'Panel title' });
    await user.clear(title);
    await user.type(title, 'Traffic{Enter}');
    await screen.findByRole('link', { name: 'Open Overview' });
    expect((await spec(api, 'over')).panels[0]?.title).toBe('Traffic');
    await act(async () => {
      await router.navigate(url('up'));
    });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Open Overview' })).toBeNull();
    });
  });

  it('asks for a board where none is chosen; folders are no boards', async () => {
    const { user, api } = await open();
    const save = vi.spyOn(api, 'saveBoard');
    const d = await openDialog(user);
    await user.click(add(d));
    expect(within(d).getByRole('alert')).toHaveTextContent('Choose a board first.');
    await user.click(within(d).getByRole('treeitem', { name: 'Kafka' }));
    await user.click(add(d));
    expect(within(d).getByRole('alert')).toHaveTextContent('Choose a board first.');
    expect(save).not.toHaveBeenCalled();
  });

  it('a board that search has hidden is chosen no more', async () => {
    const { user, api } = await open();
    const save = vi.spyOn(api, 'saveBoard');
    const d = await openDialog(user);
    await user.click(within(d).getByRole('treeitem', { name: 'Overview' }));
    await user.type(within(d).getByRole('searchbox', { name: 'Find a board' }), 'pay');
    await user.click(add(d));
    expect(within(d).getByRole('alert')).toHaveTextContent('Choose a board first.');
    expect(save).not.toHaveBeenCalled();
  });

  it('finds the boards of a folder by its name', async () => {
    const { user } = await open();
    const d = await openDialog(user);
    await user.type(within(d).getByRole('searchbox', { name: 'Find a board' }), 'kafka');
    expect(shown(d)).toEqual(['Shared', 'Infra', 'Kafka', 'Lag', 'Topics']);
  });

  it('makes a new board in the place chosen', async () => {
    const { user, api } = await open();
    const create = vi.spyOn(api, 'createBoard');
    const d = await openDialog(user);
    await user.click(within(d).getByRole('radio', { name: 'New board' }));
    await user.click(add(d));
    expect(within(d).getByText('Enter a name')).toBeInTheDocument();
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Fresh');
    await user.click(within(d).getByRole('button', { name: /Folder/ }));
    await user.click(await screen.findByRole('option', { name: 'Personal / Drafts' }));
    // The stub's Personal isn't private yet, and whoever puts something there is told.
    expect(d.querySelector('[data-not-private]')).not.toBeNull();
    await user.click(add(d));
    await screen.findByRole('link', { name: 'Open Fresh' });
    expect(done()).toContain('Added to Personal / Drafts / Fresh.');
    expect(create.mock.calls.map((c) => c[2])).toEqual(['drafts']);
    expect(create.mock.calls[0]?.[1].panels).toHaveLength(1);
  });

  it.each([
    [new ApiError('forbidden', 'x'), 'Your role can’t change boards.'],
    [new ApiError('notFound', 'x'), 'This board was deleted. Choose another one.'],
    [new ApiError('network', 'x'), 'The board couldn’t be saved. Try again.'],
  ])('says why it isn’t saved, and stays: %s', async (e, words) => {
    const { user, api } = await open();
    vi.spyOn(api, 'saveBoard').mockRejectedValue(e);
    const d = await openDialog(user);
    await user.click(within(d).getByRole('treeitem', { name: 'Overview' }));
    await user.click(add(d));
    await waitFor(() => {
      expect(within(d).getByRole('alert')).toHaveTextContent(words);
    });
    expect(screen.queryByRole('link', { name: /^Open / })).toBeNull();
  });

  it('a full board says so', async () => {
    const api = personalApi();
    const full = Array.from({ length: 200 }, (_, i) => ({
      id: `p-${String(i + 1)}`,
      title: '',
      grid: { x: (i % 2) * 6, y: Math.floor(i / 2) * 8, w: 6, h: 8 },
      query: { lang: 'promql' as const, text: 'up' },
      vis: { kind: 'line' as const },
    }));
    const head = await api.getBoard('demo', 'over');
    await api.saveBoard('demo', 'over', head.etag, { ...head.spec, panels: full });
    const { user } = await open({ api });
    const d = await openDialog(user);
    await user.click(within(d).getByRole('treeitem', { name: 'Overview' }));
    await user.click(add(d));
    await waitFor(() => {
      expect(within(d).getByRole('alert')).toHaveTextContent('Board is full: at most 200 panels');
    });
  });

  it('Escape leaves it, with nothing changed and the focus on Save', async () => {
    const { user, api } = await open();
    const save = vi.spyOn(api, 'saveBoard');
    await openDialog(user);
    await user.keyboard('{Escape}');
    await noDialog();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }));
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('isn’t offered to somebody who may not write boards, nor for a query that doesn’t run', async () => {
    const { user } = await open({ permissions: ['query.read', 'board.read', 'alert.rule.write'] });
    const menu = await saveMenu(user);
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((m) => m.textContent),
    ).toEqual(['Save query…', 'Alert me', 'Copy link']);
    cleanup();
    localStorage.clear();
    const app = renderApp(url('{job="a"}'), { api: personalApi() });
    await ready();
    const m = await saveMenu(app.user);
    expect(within(m).getByRole('menuitem', { name: /^Add to a board/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('a query too long for its filters says why it can’t be added', async () => {
    const q = Array.from({ length: 500 }, () => 'up').join(' or ');
    const app = renderApp(url(q, '&f=job%3Da'), { api: personalApi() });
    await ready();
    const menu = await saveMenu(app.user);
    await app.user.click(within(menu).getByRole('menuitem', { name: 'Add to a board' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Take the label filters away');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a folder deleted meanwhile: says so, and goes on with its area', async () => {
    const { user, api } = await open();
    const d = await openDialog(user);
    await user.click(within(d).getByRole('radio', { name: 'New board' }));
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Fresh');
    await user.click(within(d).getByRole('button', { name: /Folder/ }));
    await user.click(await screen.findByRole('option', { name: 'Personal / Drafts' }));
    await api.deleteFolder('demo', 'drafts');
    await user.click(add(d));
    await within(d).findByText('That folder was deleted meanwhile');
    expect(within(d).getByRole('button', { name: /Folder/ })).toHaveTextContent('Personal');
    await user.click(add(d));
    await screen.findByRole('link', { name: 'Open Fresh' });
    expect(done()).toContain('Added to Personal / Fresh.');
  });

  it('the search takes no focus from somebody who types already', async () => {
    const api = personalApi();
    const read = api.getBoardTree.bind(api);
    let show = (): void => undefined;
    vi.spyOn(api, 'getBoardTree').mockImplementation(async (...a) => {
      await new Promise<void>((r) => {
        show = r;
      });
      return read(...a);
    });
    const { user } = await open({ api });
    const menu = await saveMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Add to a board' }));
    const d = await dialog('Add to a board');
    const title = within(d).getByRole('textbox', { name: 'Panel title' });
    await user.clear(title);
    await user.keyboard('My');
    act(() => {
      show();
    });
    await within(d).findByRole('searchbox', { name: 'Find a board' });
    await user.keyboard(' title');
    expect(title).toHaveValue('My title');
  });

  it('choosing between the two by keys keeps the focus there', async () => {
    const { user } = await open();
    const d = await openDialog(user);
    await user.click(within(d).getByRole('radio', { name: 'New board' }));
    await user.keyboard('{ArrowLeft} ');
    await within(d).findByRole('searchbox', { name: 'Find a board' });
    expect(document.activeElement).toBe(within(d).getByRole('radio', { name: 'Existing board' }));
  });

  it('a list of boards that can’t be read says so, and is asked for again', async () => {
    const api = personalApi();
    const read = vi.spyOn(api, 'getBoardTree').mockRejectedValue(new ApiError('network', 'x'));
    const { user } = await open({ api });
    const menu = await saveMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Add to a board' }));
    const d = await dialog('Add to a board');
    const again = await within(d).findByRole('button', { name: 'Try again' });
    read.mockRestore();
    await user.click(again);
    await within(d).findByRole('treeitem', { name: 'Lag' });
  });
});
