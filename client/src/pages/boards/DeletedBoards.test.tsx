/** `unit:deleted-boards` (SRF-092): the way to the list, what a row says beforehand, and bringing a board back. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardHistoryApi, BoardReturned, DeletedBoard } from '../../api/boardHistory';
import { ApiError } from '../../api/types';
import { StubApi } from '../../api/StubApi';
import { defaultSeed } from '../../api/stubData';
import { invalidateBoardFolders, invalidateBoardLists } from '../../boards/queries';
import { api as treeApi } from '../../test/boardTree';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../test/renderApp';

beforeEach(installResizeObserver);

const row = (more: Partial<DeletedBoard> = {}): DeletedBoard => ({
  uid: 'd-1',
  title: 'Campaigns',
  folder: 'shop',
  place: ['Shop'],
  area: 'shared',
  private: false,
  linkTaken: false,
  deletedAt: new Date(T - 3_600_000).toISOString(),
  deletedBy: { kind: 'user', id: 'u-ben', name: 'Ben Lindqvist' },
  ...more,
});
const back = (more: Partial<BoardReturned> = {}): BoardReturned => ({
  uid: 'd-1',
  title: 'Campaigns',
  version: 4,
  etag: '7',
  folder: 'shop',
  place: ['Shop'],
  changed: true,
  linkTaken: false,
  ...more,
});
const refused = (reason: string): ApiError =>
  new ApiError('conflict', 'x', { detail: { hint: { reason } } });

function open(rows: DeletedBoard[], url = '/t/demo/deleted-boards') {
  const api = treeApi();
  const deleted = vi.fn<BoardHistoryApi['deleted']>().mockResolvedValue({ items: rows });
  const bringBack = vi.fn<BoardHistoryApi['bringBack']>().mockResolvedValue(back());
  api.boardHistory = () => Promise.resolve({ deleted, bringBack } as never);
  return { ...renderApp(url, { api }), api, deleted, bringBack };
}
const line = (title: string) => screen.findByRole('row', { name: new RegExp(`^${title}`) });
const press = async (title: string, name: string) =>
  within(await line(title)).findByRole('button', { name: `${name} “${title}”` });

describe('unit:deleted-boards', () => {
  it('is reached from the Boards page, by who may edit, and has the board until it is back', async () => {
    const api = new StubApi();
    await api.deleteBoard('demo', 'b-2', '1');
    const { user, router } = renderApp('/t/demo/boards', { api });
    await user.click(await screen.findByRole('button', { name: 'Deleted boards' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/deleted-boards\?from=/);
    });
    // The heading is the header's: it is that of the page before until this one has told its title.
    expect(await screen.findByRole('heading', { level: 1, name: 'Deleted boards' })).toBeVisible();
    await user.click(await press('Checkout latency', 'Bring back'));
    const link = await within(await line('Checkout latency')).findByRole('link', {
      name: 'Checkout latency',
    });
    await waitFor(() => {
      expect(link).toHaveAttribute('href', expect.stringMatching(/\/board\/b-2\?/));
    });
    expect((await api.getBoard('demo', 'b-2')).title).toBe('Checkout latency');
    const { items } = await (await api.boardHistory()).deleted('');
    expect(items).toEqual([]);
  });

  it('is not for who may only read', async () => {
    const api = new StubApi({
      ...defaultSeed,
      session: { ...defaultSeed.session, permissions: [] },
    });
    const first = renderApp('/t/demo/boards', { api });
    await screen.findByRole('table', { name: 'Boards in Shared' });
    expect(screen.queryByRole('button', { name: 'Deleted boards' })).toBeNull();
    first.view.unmount();
    renderApp('/t/demo/deleted-boards', { api });
    expect(await screen.findByText(/Editor/)).toBeVisible();
  });

  it('says beforehand where each was, who deleted it, and what will be different', async () => {
    const { deletedBy, ...unknown } = row({ uid: 'd-3', title: 'Old', private: true });
    expect(deletedBy).toBeDefined();
    open([
      row(),
      row({
        uid: 'd-2',
        title: 'Ads',
        folderGone: ['Shop', 'Ads'],
        linkTaken: true,
        linkOpens: { uid: 'x', title: 'Search' },
      }),
      unknown,
    ]);
    expect(await line('Campaigns')).toHaveTextContent(
      /^CampaignsShared \/ Shop19 Nov 2026, 12:03:00Ben LindqvistBring back$/,
    );
    const ads = await line('Ads');
    expect(ads).toHaveTextContent('Link is taken by “Search”');
    expect(ads).toHaveTextContent('Shared / Shop / AdsFolder is gone');
    expect(within(ads).getByRole('button', { name: 'Bring back… “Ads”' })).toBeVisible();
    expect(await line('Old')).toHaveTextContent('Only you can open it');
    // What happened to it is in its history.
    expect(
      within(await line('Campaigns')).getByRole('link', { name: 'Campaigns' }),
    ).toHaveAttribute('href', expect.stringMatching(/\/board\/d-1\/history\?/));
  });

  it('brings a board back at once, keeps its row, and has the way to it', async () => {
    const { user, router, bringBack } = open([row({ linkTaken: true })]);
    bringBack.mockResolvedValue(back({ linkTaken: true }));
    await user.click(await press('Campaigns', 'Bring back'));
    // Where the row says: if that folder was deleted since, the server says so.
    expect(bringBack).toHaveBeenCalledWith('d-1', { folder: 'shop' });
    expect(await screen.findByText('“Campaigns” is back in Shared / Shop')).toBeVisible();
    expect(await line('Campaigns')).toHaveTextContent('New link');
    const go = await press('Campaigns', 'Open');
    expect(go).toHaveFocus();
    await user.click(go);
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/board\/d-1\?/);
    });
  });

  it('asks where to when its folder is gone: the folder around it is chosen', async () => {
    const { user, bringBack } = open([row({ folderGone: ['Shop', 'Ads'] })]);
    bringBack.mockResolvedValue(back({ folder: 'kafka', place: ['Infra', 'Kafka'] }));
    await user.click(await press('Campaigns', 'Bring back…'));
    const dialog = await screen.findByRole('dialog', { name: 'Bring back “Campaigns”' });
    expect(dialog).toHaveTextContent('Its folder “Ads” was deleted.');
    const shop = await within(dialog).findByRole('treeitem', { name: 'Shop' });
    expect(shop).toHaveAttribute('aria-selected', 'true');
    // A return doesn't change the area.
    expect(within(dialog).queryByRole('treeitem', { name: 'Personal' })).toBeNull();
    await user.click(within(dialog).getByRole('treeitem', { name: 'Kafka' }));
    await user.click(within(dialog).getByRole('button', { name: 'Bring back' }));
    expect(bringBack).toHaveBeenCalledWith('d-1', { folder: 'kafka' });
    expect(await screen.findByText('“Campaigns” is back in Shared / Infra / Kafka')).toBeVisible();
  });

  it('makes the folder again, once, also when the board needs a second try', async () => {
    const { user, api, bringBack } = open([row({ folderGone: ['Shop', 'Ads'] })]);
    const create = vi.spyOn(api, 'createFolder');
    bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
    await user.click(await press('Campaigns', 'Bring back…'));
    const dialog = await screen.findByRole('dialog');
    await user.click(
      await within(dialog).findByRole('checkbox', { name: 'Make the folder “Ads” again in Shop' }),
    );
    const go = within(dialog).getByRole('button', { name: 'Bring back' });
    await user.click(go);
    expect(
      await within(dialog).findByText('“Campaigns” did not come back. Try again.'),
    ).toBeVisible();
    await user.click(go);
    await waitFor(() => {
      expect(bringBack).toHaveBeenCalledTimes(2);
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      'demo',
      'Ads',
      'shop',
      expect.stringMatching(/^[a-z0-9]+$/),
    );
    const made = (await create.mock.results[0]?.value) as { uid: string };
    expect(bringBack).toHaveBeenLastCalledWith('d-1', { folder: made.uid });
  });

  it('asks before everyone sees what only one person saw, also when the server says so first', async () => {
    const { user, bringBack } = open([row({ private: true }), row({ uid: 'd-2', title: 'Ads' })]);
    await user.click(await press('Campaigns', 'Bring back…'));
    let dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Everyone in the organisation will see it.');
    expect(bringBack).not.toHaveBeenCalled();
    const show = (): HTMLElement =>
      within(dialog).getByRole('button', { name: 'Bring back and show it' });
    await waitFor(() => {
      expect(show()).toBeEnabled();
    });
    await user.click(show());
    expect(bringBack).toHaveBeenCalledWith('d-1', { folder: 'shop', showPrivate: true });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    bringBack.mockRejectedValueOnce(refused('private'));
    await user.click(await press('Ads', 'Bring back'));
    dialog = await screen.findByRole('dialog', { name: 'Bring back “Ads”' });
    expect(bringBack).toHaveBeenLastCalledWith('d-2', { folder: 'shop' });
    expect(dialog).toHaveTextContent('Everyone in the organisation will see it.');
  });

  it.each([
    [
      new ApiError('forbidden', 'x'),
      'You may not edit boards any more, so “Campaigns” did not come back',
    ],
    [new ApiError('invalid', 'x'), '“Campaigns” did not come back: the server refused it'],
    [
      new ApiError('badResponse', 'x'),
      'No answer came: “Campaigns” may be back or not. You can press again.',
    ],
    [refused('not_deleted'), '“Campaigns” isn’t deleted any more'],
    [new ApiError('notFound', 'x'), '“Campaigns” isn’t there any more'],
    [new ApiError('unavailable', 'x'), '“Campaigns” did not come back. Try again.'],
    [
      new ApiError('network', 'x'),
      'No answer came: “Campaigns” may be back or not. You can press again.',
    ],
  ])('says why it did not come back: %s', async (e, text) => {
    const { user, bringBack } = open([row()]);
    bringBack.mockRejectedValueOnce(e);
    await user.click(await press('Campaigns', 'Bring back'));
    expect(await screen.findByText(text)).toBeVisible();
  });

  it('a folder that is gone meanwhile, or of the other area, is told in the dialog', async () => {
    const { user, bringBack } = open([row({ folderGone: ['Ads'], folder: 'root', place: [] })]);
    await user.click(await press('Campaigns', 'Bring back…'));
    const dialog = await screen.findByRole('dialog');
    for (const [key, text] of [
      ['boards.folder.unknown', 'That folder was deleted meanwhile'],
      ['boards.folder.area', 'That folder is in the other area by now'],
    ] as const) {
      bringBack.mockRejectedValueOnce(
        new ApiError('invalid', 'x', { fields: [{ pointer: '/folder', messageKey: key }] }),
      );
      await user.click(within(dialog).getByRole('button', { name: 'Bring back' }));
      expect(await within(dialog).findByText(text)).toBeVisible();
    }
  });

  it('searches on the server and keeps the words in the address; more come on a press', async () => {
    const { user, router, deleted } = open([row()]);
    await line('Campaigns');
    deleted.mockImplementation((_q, cursor) =>
      cursor === undefined
        ? Promise.resolve({ items: [row({ title: 'Ads' })], nextCursor: 'c1' })
        : Promise.reject(
            new ApiError('invalid', 'x', {
              fields: [{ pointer: '/cursor', messageKey: 'boards.cursor.invalid' }],
            }),
          ),
    );
    await user.type(screen.getByRole('searchbox', { name: 'Search deleted boards' }), 'ad');
    const ads = await line('Ads');
    expect(ads.querySelector('mark')).toHaveTextContent('Ad');
    expect(locationOf(router)).toContain('q=ad');
    expect(deleted.mock.lastCall?.[0]).toBe('ad');
    await user.click(screen.getByRole('button', { name: 'Show older' }));
    expect(
      await screen.findByText('The list has changed meanwhile. Read it again from the start.'),
    ).toBeVisible();
    deleted.mockResolvedValue({ items: [row({ title: 'Ad hoc' })] });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await line('Ad hoc')).toBeVisible();
  });

  it('says that there are none, that none has the name, and that the list can’t be read', async () => {
    const first = open([]);
    expect(await screen.findByText('No deleted boards')).toBeVisible();
    await first.user.type(screen.getByRole('searchbox'), 'zz');
    expect(await screen.findByText('No deleted board is called “zz”')).toBeVisible();
    first.view.unmount();
    const { deleted, user } = open([row()]);
    await line('Campaigns');
    deleted.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
    await user.type(screen.getByRole('searchbox'), 'c');
    expect(await screen.findByText('The deleted boards can’t be read now.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await line('Campaigns')).toBeVisible();
  });

  const newer = new Date(T - 60_000).toISOString();

  it('a board that came back and is deleted again can be brought back again', async () => {
    const { user, deleted, bringBack, queryClient } = open([row()]);
    await user.click(await press('Campaigns', 'Bring back'));
    await press('Campaigns', 'Open');
    deleted.mockResolvedValue({ items: [row({ deletedAt: newer })] });
    await queryClient.invalidateQueries({ queryKey: ['deletedBoards'] });
    await user.click(await press('Campaigns', 'Bring back'));
    expect(bringBack).toHaveBeenCalledTimes(2);
    expect(await press('Campaigns', 'Open')).toBeVisible();
  });

  it('a board deleted from the menu beside the page is listed at once', async () => {
    const { deleted, queryClient } = open([row()]);
    await line('Campaigns');
    deleted.mockResolvedValue({ items: [row({ uid: 'd-9', title: 'Late' }), row()] });
    await invalidateBoardLists(queryClient);
    expect(await line('Late')).toBeVisible();
  });

  it('while it searches it says neither that there are none nor how many', async () => {
    const { user, deleted } = open([row()]);
    await line('Campaigns');
    let answer: (list: { items: DeletedBoard[] }) => void = () => undefined;
    const wait = (): Promise<{ items: DeletedBoard[] }> => new Promise((done) => (answer = done));
    deleted.mockImplementation(wait);
    const field = screen.getByRole('searchbox');
    await user.type(field, 'zz');
    expect(await screen.findByText('Loading the deleted boards…')).toBeVisible();
    expect(screen.queryByText(/No deleted board/)).toBeNull();
    answer({ items: [] });
    expect(await screen.findByText('No deleted board is called “zz”')).toBeVisible();
    await user.clear(field);
    // What was read of all of them is there again.
    expect(await line('Campaigns')).toBeVisible();
    expect(screen.queryByText(/No deleted board/)).toBeNull();
    await user.type(field, 'camp');
    expect(await line('Campaigns')).toBeVisible();
    expect(screen.queryByText('1 found')).toBeNull();
  });

  it('finds a name without its accents, as the Boards page does, and hints where it may not', async () => {
    const { user, deleted } = open([row({ title: 'Café orders' })]);
    await line('Café orders');
    deleted.mockResolvedValue({ items: [] });
    await user.type(screen.getByRole('searchbox'), 'cafe');
    await waitFor(() => {
      expect(deleted.mock.lastCall?.[0]).toBe('cafe');
    });
    expect((await line('Café orders')).querySelector('mark')).toHaveTextContent('Café');
    cleanup();
    const more = open([row()]);
    more.deleted.mockResolvedValue({ items: [row()], nextCursor: 'c' });
    await more.queryClient.invalidateQueries({ queryKey: ['deletedBoards'] });
    await screen.findByRole('button', { name: 'Show older' });
    more.deleted.mockResolvedValue({ items: [] });
    await more.user.type(screen.getByRole('searchbox'), 'zz');
    expect(await screen.findByText(/type accented letters as they are written/)).toBeVisible();
  });

  it('a later read that fails leaves the rows, with the line above them', async () => {
    const { user, deleted, queryClient } = open([row()]);
    await user.click(await press('Campaigns', 'Bring back'));
    await press('Campaigns', 'Open');
    deleted.mockRejectedValue(new ApiError('unavailable', 'x'));
    await queryClient.invalidateQueries({ queryKey: ['deletedBoards'] });
    expect(await screen.findByText('The deleted boards can’t be read now.')).toBeVisible();
    expect(await press('Campaigns', 'Open')).toBeVisible();
  });

  it('gives the focus to the next row, or to the search, when its row goes', async () => {
    const { user, deleted, bringBack } = open([row(), row({ uid: 'd-2', title: 'Ads' })]);
    await line('Campaigns');
    bringBack.mockRejectedValue(refused('not_deleted'));
    deleted.mockResolvedValue({ items: [row({ uid: 'd-2', title: 'Ads' })] });
    await user.click(await press('Campaigns', 'Bring back'));
    await waitFor(async () => {
      expect(within(await line('Ads')).getByRole('link')).toHaveFocus();
    });
    deleted.mockResolvedValue({ items: [] });
    await user.click(await press('Ads', 'Bring back'));
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveFocus();
    });
  });

  it('a dialog that learns that the board is back has the list read again', async () => {
    const { user, deleted, bringBack } = open([row({ folderGone: ['Shop', 'Ads'] })]);
    await user.click(await press('Campaigns', 'Bring back…'));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('tree');
    bringBack.mockRejectedValue(refused('not_deleted'));
    deleted.mockResolvedValue({ items: [] });
    await user.click(within(dialog).getByRole('button', { name: 'Bring back' }));
    expect(await within(dialog).findByText('“Campaigns” isn’t deleted any more')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('No deleted boards')).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveFocus();
    });
  });

  it('a folder deleted or moved beside the page, here or in another window, has the list read again', async () => {
    const { user, deleted, bringBack, queryClient } = open([row()]);
    await line('Campaigns');
    deleted.mockResolvedValue({
      items: [row({ folder: 'root', place: [], folderGone: ['Shop'] })],
    });
    await invalidateBoardFolders(queryClient);
    await user.click(await press('Campaigns', 'Bring back…'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Its folder “Shop” was deleted.');
    expect(bringBack).not.toHaveBeenCalled();
  });

  it('a row that is older than the deletion of its folder brings nothing back elsewhere: it is read again', async () => {
    const { user, deleted, bringBack } = open([row()]);
    await line('Campaigns');
    const gone = new ApiError('invalid', 'x', {
      fields: [{ pointer: '/folder', messageKey: 'boards.folder.unknown' }],
    });
    bringBack.mockRejectedValueOnce(gone);
    deleted.mockResolvedValue({
      items: [row({ folder: 'root', place: [], folderGone: ['Shop'] })],
    });
    await user.click(await press('Campaigns', 'Bring back'));
    expect(bringBack).toHaveBeenCalledWith('d-1', { folder: 'shop' });
    expect(await screen.findByText('That folder was deleted meanwhile')).toBeVisible();
    expect(await press('Campaigns', 'Bring back…')).toBeVisible();
  });

  it('an open dialog learns of it too, and asks where to', async () => {
    const { user, deleted, bringBack } = open([row({ private: true })]);
    await user.click(await press('Campaigns', 'Bring back…'));
    const dialog = await screen.findByRole('dialog');
    const show = (): HTMLElement =>
      within(dialog).getByRole('button', { name: 'Bring back and show it' });
    await waitFor(() => {
      expect(show()).toBeEnabled();
    });
    bringBack.mockRejectedValueOnce(
      new ApiError('invalid', 'x', {
        fields: [{ pointer: '/folder', messageKey: 'boards.folder.unknown' }],
      }),
    );
    deleted.mockResolvedValue({
      items: [
        row({ private: true, folder: 'infra', place: ['Infra'], folderGone: ['Infra', 'Shop'] }),
      ],
    });
    await user.click(show());
    expect(await within(dialog).findByRole('treeitem', { name: 'Infra' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => {
      expect(show()).toBeEnabled();
    });
    await user.click(show());
    expect(bringBack).toHaveBeenLastCalledWith('d-1', { folder: 'infra', showPrivate: true });
  });

  it('a row found by its accents goes too when the board isn’t deleted any more', async () => {
    const { user, deleted, bringBack } = open([row({ title: 'Café orders' })]);
    await line('Café orders');
    deleted.mockResolvedValue({ items: [] });
    await user.type(screen.getByRole('searchbox'), 'cafe');
    await waitFor(() => {
      expect(deleted.mock.lastCall?.[0]).toBe('cafe');
    });
    bringBack.mockRejectedValue(refused('not_deleted'));
    await user.click(await press('Café orders', 'Bring back'));
    expect(await screen.findByText('No deleted board is called “cafe”')).toBeVisible();
  });

  describe('the folder made again', () => {
    const start = async () => {
      const all = open([row({ folderGone: ['Shop', 'Ads'] })]);
      await all.user.click(await press('Campaigns', 'Bring back…'));
      const dialog = await screen.findByRole('dialog');
      await all.user.click(await within(dialog).findByRole('checkbox'));
      const go = (): Promise<void> =>
        all.user.click(within(dialog).getByRole('button', { name: 'Bring back' }));
      return { ...all, dialog, go };
    };

    const ads = async (api: StubApi) =>
      (await api.getBoardTree('demo')).folders.filter((f) => f.title === 'Ads');
    /** The folder is made, or not, and the answer is lost. */
    const loseMaking = (api: StubApi, isMade: boolean) => {
      const create = vi.spyOn(api, 'createFolder');
      create.mockImplementationOnce(async (...p) => {
        if (isMade) await StubApi.prototype.createFolder.apply(api, p);
        throw new ApiError('network', 'lost');
      });
      return create;
    };
    const choose = (at: Awaited<ReturnType<typeof start>>, name: string) =>
      at.user.click(within(at.dialog).getByRole('treeitem', { name }));
    const cancel = (at: Awaited<ReturnType<typeof start>>) =>
      at.user.click(within(at.dialog).getByRole('button', { name: 'Cancel' }));
    const unsure = (dialog: HTMLElement) =>
      within(dialog).findByText(/^No answer came: the folder “Ads” may be made or not/);
    const notBack = '“Campaigns” did not come back. Try again.';

    it('stays where it was made when another place is chosen, and is told', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      const move = vi.spyOn(api, 'updateFolder');
      bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      await choose(at, 'Kafka');
      bringBack.mockImplementationOnce((_uid, how) =>
        Promise.resolve(back({ folder: how.folder ?? '', place: ['Infra', 'Kafka', 'Ads'] })),
      );
      await go();
      expect(
        await screen.findByText(
          '“Campaigns” is back in Shared / Infra / Kafka / Ads. The folder “Ads” was made in Shop, and is empty',
        ),
      ).toBeVisible();
      expect(move).not.toHaveBeenCalled();
      const made = await ads(api);
      expect(made.map((f) => f.parent).sort()).toEqual(['kafka', 'shop']);
      expect(bringBack).toHaveBeenLastCalledWith('d-1', {
        folder: made.find((f) => f.parent === 'kafka')?.uid,
      });
    });

    it('somebody else’s folder of that name is never taken for it, moved or named', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      const theirs = await api.createFolder('demo', 'Ads', 'shop');
      await api.moveBoard('demo', 'pay', theirs.uid);
      const move = vi.spyOn(api, 'updateFolder');
      loseMaking(api, false);
      await go();
      await unsure(dialog);
      await go();
      expect(
        await within(dialog).findByText('A folder with this name is already here'),
      ).toBeVisible();
      expect(bringBack).not.toHaveBeenCalled();
      bringBack.mockRejectedValue(new ApiError('unavailable', 'x'));
      await choose(at, 'Kafka');
      await go();
      await within(dialog).findByText(notBack);
      await cancel(at);
      expect(
        await screen.findByText('The folder “Ads” was made in Kafka, and is empty'),
      ).toBeVisible();
      expect(move).not.toHaveBeenCalled();
      const all = await ads(api);
      expect(all.find((f) => f.uid === theirs.uid)?.parent).toBe('shop');
      expect(bringBack.mock.calls.map(([, how]) => how.folder)).not.toContain(theirs.uid);
    });

    it('a lost answer, then another place: what may be in the first is told', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      loseMaking(api, true);
      await go();
      await unsure(dialog);
      await choose(at, 'Kafka');
      bringBack.mockRejectedValue(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      await cancel(at);
      expect(
        await screen.findByText(
          'The folder “Ads” was made in Shop, and is empty. The folder “Ads” was made in Kafka, and is empty',
        ),
      ).toBeVisible();
    });

    it('needs nothing but its uid to go on after a lost answer', async () => {
      const { api, dialog, go, bringBack } = await start();
      const create = loseMaking(api, true);
      await go();
      await unsure(dialog);
      // No way to look for it.
      vi.spyOn(api, 'getBoardTree').mockRejectedValue(new ApiError('network', 'x'));
      await go();
      await waitFor(() => {
        expect(bringBack).toHaveBeenCalledTimes(1);
      });
      const uids = create.mock.calls.map((p) => p[3]);
      expect(uids[0]).toMatch(/^[a-z0-9]+$/);
      expect(uids).toEqual([uids[0], uids[0]]);
      expect(bringBack).toHaveBeenCalledWith('d-1', { folder: uids[0] });
    });

    it('is made once more when somebody deleted it', async () => {
      const { api, dialog, go, bringBack } = await start();
      bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      const [first] = await ads(api);
      await api.deleteFolder('demo', first?.uid ?? '');
      await go();
      await waitFor(() => {
        expect(bringBack).toHaveBeenCalledTimes(2);
      });
      const [second] = await ads(api);
      expect(second?.uid).not.toBe(first?.uid);
      expect(second?.parent).toBe('shop');
      expect(bringBack).toHaveBeenLastCalledWith('d-1', { folder: second?.uid });
    });

    it('the first place chosen again: the board goes into the folder made there', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      await choose(at, 'Kafka');
      loseMaking(api, true);
      await go();
      await unsure(dialog);
      await choose(at, 'Shop');
      await go();
      await waitFor(() => {
        expect(bringBack).toHaveBeenCalledTimes(2);
      });
      const inShop = (await ads(api)).find((f) => f.parent === 'shop');
      expect(bringBack).toHaveBeenLastCalledWith('d-1', { folder: inShop?.uid });
    });

    it('one that somebody deleted is in no way of another place, and isn’t told', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      bringBack.mockRejectedValue(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      await api.deleteFolder('demo', (await ads(api))[0]?.uid ?? '');
      await choose(at, 'Kafka');
      await go();
      await waitFor(() => {
        expect(bringBack).toHaveBeenCalledTimes(2);
      });
      await cancel(at);
      expect(
        await screen.findByText('The folder “Ads” was made in Kafka, and is empty'),
      ).toBeVisible();
    });

    it.each([
      ['it can’t be seen', 'The folder “Ads” was made in Shop'],
      ['somebody uses it', 'The folder “Ads” was made in Shop'],
      ['it may not be made', 'The folder “Ads” may have been made in Shop'],
    ])('says no more than is known: %s', async (what, text) => {
      const at = await start();
      at.bringBack.mockRejectedValue(new ApiError('unavailable', 'x'));
      if (what === 'it may not be made') loseMaking(at.api, true);
      await at.go();
      await within(at.dialog).findByText(what === 'it may not be made' ? /may be made/ : notBack);
      if (what === 'somebody uses it')
        await at.api.moveBoard('demo', 'pay', (await ads(at.api))[0]?.uid ?? '');
      else vi.spyOn(at.api, 'getBoardTree').mockRejectedValue(new ApiError('network', 'x'));
      await cancel(at);
      expect(await screen.findByText(text)).toBeVisible();
    });

    it('one that somebody moved isn’t used for the place chosen: the dialog says where it is, and asks', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      const [first] = await ads(api);
      await api.updateFolder('demo', first?.uid ?? '', { parent: 'kafka' });
      await go();
      expect(
        await within(dialog).findByText(
          'The folder “Ads” that was made here is in Shared / Infra / Kafka now. Choose it there, or press again to make another in Shop.',
        ),
      ).toBeVisible();
      expect(bringBack).toHaveBeenCalledTimes(1);
      bringBack.mockImplementationOnce((_uid, how) =>
        Promise.resolve(back({ folder: how.folder ?? '', place: ['Shop', 'Ads'] })),
      );
      await go();
      expect(
        await screen.findByText(
          '“Campaigns” is back in Shared / Shop / Ads. The folder “Ads” that was made in Shop is in Shared / Infra / Kafka now',
        ),
      ).toBeVisible();
      const other = (await ads(api)).find((f) => f.parent === 'shop');
      expect(other?.uid).not.toBe(first?.uid);
      expect(bringBack).toHaveBeenLastCalledWith('d-1', { folder: other?.uid });
    });

    it('one that is in the other area by now is not used again, but told', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      bringBack.mockImplementationOnce(async (_uid, how) => {
        await api.updateFolder('demo', how.folder ?? '', { parent: 'personal', confirm: true });
        throw new ApiError('invalid', 'x', {
          fields: [{ pointer: '/folder', messageKey: 'boards.folder.area' }],
        });
      });
      await go();
      await within(dialog).findByText('That folder is in the other area by now');
      await cancel(at);
      expect(
        await screen.findByText('The folder “Ads” that was made in Shop is in Personal now'),
      ).toBeVisible();
    });

    it('the board is back at once, whatever the read of the folder left behind does', async () => {
      const at = await start();
      const { api, dialog, go, bringBack } = at;
      bringBack.mockRejectedValueOnce(new ApiError('unavailable', 'x'));
      await go();
      await within(dialog).findByText(notBack);
      await choose(at, 'Kafka');
      bringBack.mockImplementationOnce((_uid, how) =>
        Promise.resolve(back({ folder: how.folder ?? '', place: ['Infra', 'Kafka', 'Ads'] })),
      );
      let answer = (): void => undefined;
      const wait = new Promise<void>((r) => (answer = r));
      vi.spyOn(api, 'getBoardTree').mockImplementation(async (...p) => {
        await wait;
        return StubApi.prototype.getBoardTree.apply(api, p);
      });
      await go();
      const isBack = '“Campaigns” is back in Shared / Infra / Kafka / Ads';
      expect(await screen.findByText(isBack)).toBeVisible();
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      answer();
      expect(
        await screen.findByText(`${isBack}. The folder “Ads” was made in Shop, and is empty`),
      ).toBeVisible();
    });

    it('isn’t called empty when the board may be in it', async () => {
      const at = await start();
      at.bringBack.mockRejectedValue(new ApiError('network', 'x'));
      await at.go();
      await within(at.dialog).findByText(/“Campaigns” may be back or not/);
      await cancel(at);
      expect(
        await screen.findByText('The folder “Ads” was made in Shop, and “Campaigns” may be in it'),
      ).toBeVisible();
    });

    it('Cancel while it is being made: it is told once it is made, and the board stays', async () => {
      const at = await start();
      let answer = (): void => undefined;
      vi.spyOn(at.api, 'createFolder').mockImplementationOnce(async (...p) => {
        await new Promise<void>((r) => (answer = r));
        return StubApi.prototype.createFolder.apply(at.api, p);
      });
      await at.go();
      await cancel(at);
      expect(screen.queryByText(/The folder “Ads”/)).toBeNull();
      answer();
      expect(
        await screen.findByText('The folder “Ads” was made in Shop, and is empty'),
      ).toBeVisible();
      expect(at.bringBack).not.toHaveBeenCalled();
    });

    it('tells a folder that may be made or not from a board that may be back, and takes it then', async () => {
      const { api, dialog, go, bringBack } = await start();
      const create = vi.spyOn(api, 'createFolder');
      create.mockImplementationOnce(async (...p) => {
        await StubApi.prototype.createFolder.apply(api, p);
        throw new ApiError('network', 'lost');
      });
      await go();
      expect(
        await within(dialog).findByText(
          'No answer came: the folder “Ads” may be made or not. The board is still deleted. You can press again.',
        ),
      ).toBeVisible();
      expect(bringBack).not.toHaveBeenCalled();
      await go();
      await waitFor(() => {
        expect(bringBack).toHaveBeenCalledTimes(1);
      });
      const { folders } = await api.getBoardTree('demo');
      const made = folders.filter((f) => f.title === 'Ads');
      expect(made).toHaveLength(1);
      expect(bringBack).toHaveBeenCalledWith('d-1', { folder: made[0]?.uid });
    });

    it('says that the folder could not be made', async () => {
      const { api, dialog, go } = await start();
      vi.spyOn(api, 'createFolder').mockRejectedValue(new ApiError('unavailable', 'x'));
      await go();
      expect(
        await within(dialog).findByText('The folder “Ads” could not be made. Try again.'),
      ).toBeVisible();
    });
  });
});
