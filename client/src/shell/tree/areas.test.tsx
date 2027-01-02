/** The areas Shared and Personal in the menu (#879, IA-029): `unit:tree-areas`. */
import { act, screen, waitFor, within } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  dialog,
  focused,
  names,
  noDialog,
  personalApi,
  pick,
  row,
  settle,
  show,
  slowTree,
} from '../../test/boardTree';
import { readTreeMemory } from '../boardsNavState';
import { boardTreeLoader } from '../BoardsNav';

const IN_LOG =
  'Only you can open it. What you do in it is in the organisation’s audit log, with names.';
const NOTICE =
  'Not private yet. Until sign-in is set up, everyone who can open this site sees these boards.';

afterEach(() => {
  boardTreeLoader.reset();
  vi.restoreAllMocks();
});

/** The name in the area's own row, not in the stand-in. */
const area = (name: string) =>
  within(row(name)).getByText(name, { selector: 'aside [data-tree-row] *' });
const nav = () => screen.getByRole('navigation', { name: 'Main' });

describe('unit:tree-areas', () => {
  it('two first-level rows; Personal is closed while it is empty', async () => {
    await show('/t/demo/admin');
    expect(names()).toEqual(['Shared', 'Infra', 'Shop', 'Overview', 'Payments', 'Personal']);
    for (const [name, open, at] of [
      ['Shared', 'true', '1'],
      ['Personal', 'false', '2'],
    ] as const) {
      expect(row(name)).toHaveAttribute('aria-level', '1');
      expect(row(name)).toHaveAttribute('aria-expanded', open);
      expect(row(name)).toHaveAttribute('aria-posinset', at);
      expect(row(name)).toHaveAttribute('aria-setsize', '2');
    }
  });

  it('Personal opens once it holds something; what the user did is remembered', async () => {
    const { user, view } = await show('/t/demo/admin', [], personalApi());
    expect(names().slice(-3)).toEqual(['Personal', 'Drafts', 'Mine']);
    await user.click(area('Personal'));
    await user.click(area('Shared'));
    await waitFor(() => {
      expect(names()).toEqual(['Shared', 'Personal']);
    });
    expect(readTreeMemory(localStorage).areas).toEqual({ 'a:root': false, 'a:personal': false });
    view.unmount();
    await show('/t/demo/admin', [], personalApi());
    expect(names()).toEqual(['Shared', 'Personal']);
  });

  it('empty areas say so, each with its own New board', async () => {
    const a = api();
    const { user } = await show('/t/demo/admin', [], a);
    await user.click(area('Personal'));
    expect(within(nav()).getByText('No personal boards')).toBeVisible();
    const create = vi.spyOn(a, 'createBoard');
    await user.click(within(nav()).getByRole('button', { name: 'New board', hidden: true }));
    const d = await dialog('New board');
    expect(within(d).getByRole('button', { name: /Folder/ })).toHaveTextContent('Personal');
    expect(d).toHaveTextContent(NOTICE);
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Notes{Enter}');
    await noDialog();
    expect(create.mock.calls[0]?.[2]).toBe('personal');
  });

  it('arrows go through the areas; F2 and Delete do nothing on them', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    act(() => {
      row('Overview').focus();
    });
    await user.keyboard('{ArrowLeft}');
    expect(focused()).toBe('Shared');
    await user.keyboard('{F2}{Delete}');
    await settle(50);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.keyboard('{ArrowLeft}');
    expect(row('Shared')).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Personal');
    await user.keyboard('{ArrowRight}');
    expect(focused()).toBe('Drafts');
    await user.keyboard('{Home}*');
    expect(row('Shared')).toHaveAttribute('aria-expanded', 'true');
  });

  it('an area has a menu: what can be made in it', async () => {
    const { user } = await show('/t/demo/admin');
    act(() => {
      row('Personal').focus();
    });
    await user.keyboard('{Shift>}{F10}{/Shift}');
    const menu = await screen.findByRole('menu', { name: 'Actions for Personal' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((x) => x.textContent)).toEqual([
      'New board here',
      'New folder here',
      'Import dashboards here…',
      'Show on the Boards page',
    ]);
  });

  it.each([
    ['Escape', (user: Awaited<ReturnType<typeof show>>['user']) => user.keyboard('{Escape}')],
    [
      'a press elsewhere',
      (user: Awaited<ReturnType<typeof show>>['user']) =>
        user.click(screen.getByRole('heading', { level: 1 })),
    ],
  ])('the notice of Personal at the lower edge goes with %s', async (_, end) => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    const about = document.querySelector('[data-pin-about]');
    if (about === null) throw new Error('no row at the lower edge');
    await user.click(about);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Not private yet.');
    await end(user);
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('a new folder: both areas to choose from, and a notice for Personal', async () => {
    const { user, api: a } = await show('/t/demo/admin', [], personalApi());
    slowTree(a);
    const create = vi.spyOn(a, 'createFolder');
    await user.click(within(nav()).getByRole('button', { name: 'New board or folder' }));
    await user.click(await screen.findByRole('menuitem', { name: 'New folder' }));
    const d = await dialog('New folder');
    const field = within(d).getByRole('button', { name: /Folder/ });
    expect(field).toHaveTextContent('Shared');
    expect(d).not.toHaveTextContent(NOTICE);
    await user.click(field);
    const options = (await screen.findAllByRole('option')).map((x) => x.textContent);
    expect(options).toEqual([
      'Shared',
      'Infra',
      'Infra / Empty one',
      'Infra / Kafka',
      'Shop',
      'Personal',
      'Personal / Drafts',
    ]);
    await user.click(screen.getByRole('option', { name: 'Personal' }));
    expect(d).toHaveTextContent(NOTICE);
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Redis{Enter}');
    await noDialog();
    expect(create.mock.calls[0]?.slice(1)).toEqual(['Redis', 'personal']);
    await waitFor(() => {
      expect(focused()).toBe('Redis');
    });
  });

  it('the first folder of Personal opens it and has the focus', async () => {
    const { user, api: a } = await show('/t/demo/admin');
    slowTree(a);
    const d = await pick(user, 'Personal', 'New folder here');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Drafts{Enter}');
    await noDialog();
    await waitFor(() => {
      expect(focused()).toBe('Drafts');
    });
  });

  it('the notice on Personal says that it isn’t private yet, then that the audit log tells of it', async () => {
    const first = await show('/t/demo/admin');
    expect(row('Personal')).toHaveAccessibleDescription(NOTICE);
    await first.user.click(screen.getByRole('button', { name: 'About Personal', hidden: true }));
    expect(await screen.findByText(NOTICE)).toBeVisible();
    expect(row('Personal')).toHaveAttribute('aria-expanded', 'false');
    first.view.unmount();
    await show('/t/demo/admin', [], personalApi({ private: true }));
    expect(row('Personal')).toHaveAccessibleDescription(IN_LOG);
  });

  it('a board of Personal has a mark in Starred, read as Personal', async () => {
    const a = personalApi();
    await a.setStarred('demo', 'mine', true);
    await show('/t/demo/admin', [], a);
    expect(await screen.findByRole('link', { name: /^Mine ?Personal$/ })).toBeVisible();
  });

  it('the move picker shows both areas', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    const d = await pick(user, 'Overview', 'Move to…');
    const at = within(d).getAllByRole('treeitem');
    expect(at[0]).toHaveTextContent('Shared');
    await user.click(within(d).getByRole('treeitem', { name: 'Personal' }));
    expect(d).toHaveTextContent(NOTICE);
    await user.click(within(d).getByRole('treeitem', { name: 'Shop' }));
    expect(d).not.toHaveTextContent(NOTICE);
  });

  const reread = async (qc: QueryClient) => {
    await act(() => qc.invalidateQueries({ queryKey: ['boardTree'] }));
    await settle(50);
  };
  const folderIn = (d: HTMLElement) => within(d).getByRole('button', { name: /Folder/ });

  it.each(['deleted', 'moved to Shared'])(
    'a new board for a folder of Personal that is %s stays in Personal, and the dialog says so',
    async (what) => {
      const { user, api: a, queryClient } = await show('/t/demo/admin', [], personalApi());
      const create = vi.spyOn(a, 'createBoard');
      const d = await pick(user, 'Drafts', 'New board here');
      if (what === 'deleted') await a.deleteFolder('demo', 'drafts');
      else await a.updateFolder('demo', 'drafts', { parent: 'root' });
      await reread(queryClient);
      expect(folderIn(d)).toHaveTextContent('Personal');
      expect(folderIn(d)).not.toHaveTextContent('Drafts');
      expect(d).toHaveTextContent('“Drafts” is no longer in Personal');
      expect(d).toHaveTextContent(NOTICE);
      await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Notes{Enter}');
      await noDialog();
      expect(create.mock.calls.map((c) => c[2])).toEqual(['personal']);
    },
  );

  it('a new folder, the same: its area stays, and one more Create makes it', async () => {
    const { user, api: a, queryClient } = await show('/t/demo/admin', [], personalApi());
    const create = vi.spyOn(a, 'createFolder');
    let d = await pick(user, 'Drafts', 'New folder here');
    await a.deleteFolder('demo', 'drafts');
    // Refused, with the tree that still has the folder.
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Redis{Enter}');
    await waitFor(() => {
      expect(folderIn(d)).toHaveTextContent(/^Personal/);
    });
    expect(d).toHaveTextContent('deleted meanwhile');
    await user.click(within(d).getByRole('button', { name: 'Create' }));
    await noDialog();
    expect(create.mock.calls.map((c) => c[2])).toEqual(['drafts', 'personal']);

    d = await pick(user, 'Redis', 'New folder here');
    await a.updateFolder('demo', 'f-1', { parent: 'root' });
    await reread(queryClient);
    expect(folderIn(d)).toHaveTextContent('Personal');
    expect(d).toHaveTextContent('“Redis” is no longer in Personal');
  });

  it('a new folder in one whose own folder is closed shows, with the focus', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    await user.click(area('Shared'));
    await user.click(within(nav()).getByRole('button', { name: 'New board or folder' }));
    await user.click(await screen.findByRole('menuitem', { name: 'New folder' }));
    const d = await dialog('New folder');
    await user.click(folderIn(d));
    await user.click(await screen.findByRole('option', { name: 'Infra / Kafka' }));
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Redis{Enter}');
    await noDialog();
    await waitFor(() => {
      expect(focused()).toBe('Redis');
    });
  });

  it('Personal’s row at the lower edge is as its own: the arrow and the ⓘ', async () => {
    const { user } = await show('/t/demo/admin', [], personalApi());
    const pin = document.querySelector('[data-tree-pin]');
    expect(pin).toHaveAttribute('data-open', '');
    const about = pin?.querySelector('[data-pin-about]');
    if (!about) throw new Error('no ⓘ');
    await user.click(about);
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    await user.click(area('Personal'));
    expect(pin).not.toHaveAttribute('data-open');
  });
});
