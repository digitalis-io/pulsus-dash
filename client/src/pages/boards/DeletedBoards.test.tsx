/** `unit:deleted-boards` (SRF-092): the way to the list, what a row says beforehand, and bringing a board back. */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardHistoryApi, BoardReturned, DeletedBoard } from '../../api/boardHistory';
import { ApiError } from '../../api/types';
import { StubApi } from '../../api/StubApi';
import { defaultSeed } from '../../api/stubData';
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
  within(await line(title)).findByRole('button', { name });

describe('unit:deleted-boards', () => {
  it('is reached from the Boards page, by who may edit, and has the board until it is back', async () => {
    const api = new StubApi();
    await api.deleteBoard('demo', 'b-2', '1');
    const { user, router } = renderApp('/t/demo/boards', { api });
    await user.click(await screen.findByRole('button', { name: 'Deleted boards' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/deleted-boards\?from=/);
    });
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('Deleted boards');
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
      row({ uid: 'd-2', title: 'Ads', folderGone: ['Shop', 'Ads'], linkTaken: true }),
      unknown,
    ]);
    expect(await line('Campaigns')).toHaveTextContent(
      /^CampaignsShared \/ Shop19 Nov 2026, 12:03:00Ben LindqvistBring back$/,
    );
    const ads = await line('Ads');
    expect(ads).toHaveTextContent('Link is taken');
    expect(ads).toHaveTextContent('Shared / Shop / AdsFolder is gone');
    expect(within(ads).getByRole('button', { name: 'Bring back…' })).toBeVisible();
    expect(await line('Old')).toHaveTextContent('Only you see it');
    // What happened to it is in its history.
    expect(
      within(await line('Campaigns')).getByRole('link', { name: 'Campaigns' }),
    ).toHaveAttribute('href', expect.stringMatching(/\/board\/d-1\/history\?/));
  });

  it('brings a board back at once, keeps its row, and has the way to it', async () => {
    const { user, router, bringBack } = open([row({ linkTaken: true })]);
    bringBack.mockResolvedValue(back({ linkTaken: true }));
    await user.click(await press('Campaigns', 'Bring back'));
    expect(bringBack).toHaveBeenCalledWith('d-1', {});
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
    expect(create).toHaveBeenCalledWith('demo', 'Ads', 'shop');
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
    expect(bringBack).toHaveBeenCalledWith('d-1', { showPrivate: true });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    bringBack.mockRejectedValueOnce(refused('private'));
    await user.click(await press('Ads', 'Bring back'));
    dialog = await screen.findByRole('dialog', { name: 'Bring back “Ads”' });
    expect(bringBack).toHaveBeenLastCalledWith('d-2', {});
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
});
