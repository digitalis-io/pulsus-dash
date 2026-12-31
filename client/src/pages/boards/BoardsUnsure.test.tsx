/**
 * `unit:boards-page-folders` (#877 part 3): the Boards page while it doesn't know the folder of its address,
 * or will never know it: nothing is made in Shared that was meant for elsewhere, and nothing is claimed.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StubApi } from '../../api/StubApi';
import { ApiError } from '../../api/types';
import { api, dialog, noDialog, personalApi, slowTree } from '../../test/boardTree';
import { renderApp } from '../../test/renderApp';

afterEach(() => {
  vi.restoreAllMocks();
});

const main = async () => within(await screen.findByRole('main'));
const table = (name: string) => screen.findByRole('table', { name });
const ADDERS = ['New folder', 'Import dashboards…', 'New board'];
async function adders(): Promise<boolean[]> {
  const at = await main();
  return ADDERS.map((name) => !at.getByRole<HTMLButtonElement>('button', { name }).disabled);
}
function drop(): void {
  const e = new Event('drop', { bubbles: true, cancelable: true });
  Object.assign(e, { dataTransfer: { types: ['Files'], files: [new File(['{}'], 'a.json')] } });
  act(() => {
    document.dispatchEvent(e);
  });
}
/** The tree can't be read until `up()`. */
function noTree(a: StubApi): () => void {
  const read = a.getBoardTree.bind(a);
  let down = true;
  a.getBoardTree = (...x) => (down ? Promise.reject(new ApiError('network', 'down')) : read(...x));
  return () => {
    down = false;
  };
}
/** The tree is on its way until `come()`. */
function lateTree(a: StubApi): () => void {
  const read = a.getBoardTree.bind(a);
  let come = (): void => undefined;
  const gate = new Promise<void>((r) => {
    come = r;
  });
  a.getBoardTree = async (...x) => {
    await gate;
    return read(...x);
  };
  return () => {
    come();
  };
}

describe('unit:boards-page-folders, a folder that is not known', () => {
  it('while the tree fails nothing can be made; with it, in the folder of the address', async () => {
    const a = personalApi({ private: true });
    const up = noTree(a);
    const { user } = renderApp('/t/demo/boards?folder=drafts', { api: a });
    await table('All boards');
    expect(await adders()).toEqual([false, false, false]);
    drop();
    expect(screen.queryByRole('dialog')).toBeNull();
    up();
    await user.click((await main()).getByRole('button', { name: 'Retry' }));
    await (await main()).findByText('This folder is empty');
    expect(await adders()).toEqual([true, true, true]);
    await user.click((await main()).getByRole('button', { name: 'New board' }));
    expect(
      within(await dialog('New board')).getByRole('button', { name: /^Personal \/ Drafts Folder/ }),
    ).toBeVisible();
  });

  it('while the tree is on its way nothing can be made there, and no area is marked', async () => {
    const a = personalApi({ private: true });
    const come = lateTree(a);
    renderApp('/t/demo/boards?folder=drafts', { api: a });
    await (await main()).findByRole('button', { name: 'New board' });
    expect(await adders()).toEqual([false, false, false]);
    drop();
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const x of (await main()).queryAllByRole('radio')) expect(x).not.toBeChecked();
    act(come);
    await (await main()).findByText('This folder is empty');
    expect(await adders()).toEqual([true, true, true]);
  });

  it('the areas themselves are known without the tree', async () => {
    const a = personalApi({ private: true });
    noTree(a);
    const made = vi.spyOn(a, 'createBoard');
    const { user } = renderApp('/t/demo/boards?folder=personal', { api: a });
    await table('All boards');
    expect(await adders()).toEqual([false, true, true]);
    await user.click((await main()).getByRole('button', { name: 'New board' }));
    const d = await dialog('New board');
    expect(within(d).queryByText(/Not private yet/)).toBeNull();
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Draft{Enter}');
    await waitFor(() => {
      expect(made).toHaveBeenCalled();
    });
    expect(made.mock.calls[0]?.[2]).toBe('personal');
  });

  it('a folder nobody finds: no claim, no rows of another place, nothing made until one is chosen', async () => {
    const { user } = renderApp('/t/demo/boards?folder=nope', { api: api() });
    expect(await (await main()).findByText('This folder can’t be opened')).toBeVisible();
    expect((await main()).queryByText(/was deleted/)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(await adders()).toEqual([false, false, false]);
    drop();
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const x of (await main()).getAllByRole('radio')) expect(x).not.toBeChecked();
    // The search is for everything, wherever one is.
    await user.keyboard('lag');
    await table('Boards and folders found');
    await user.keyboard('{Escape}');
    await user.click((await main()).getByRole('radio', { name: 'Shared' }));
    await table('Boards in Shared');
    expect(await adders()).toEqual([true, true, true]);
  });
});

describe('unit:boards-page-folders, whether Personal is private', () => {
  it('is said once the tree says so', async () => {
    const a = personalApi();
    const come = lateTree(a);
    renderApp('/t/demo/boards?folder=personal', { api: a });
    await (await main()).findByRole('button', { name: 'New board' });
    expect((await main()).queryByText(/Not private yet/)).toBeNull();
    act(come);
    expect(await (await main()).findByText(/Not private yet/)).toBeVisible();
  });

  it('without a tree a copy out of Personal says who will see it', async () => {
    const a = personalApi({ private: true });
    noTree(a);
    const { user } = renderApp('/t/demo/boards?folder=personal', { api: a });
    await table('All boards');
    expect((await main()).queryByText(/Not private yet/)).toBeNull();
    await user.click((await main()).getByRole('button', { name: 'Actions for Mine' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Make a copy…' }));
    const d = await dialog();
    expect(within(d).queryByText(/Not private yet/)).toBeNull();
    await user.click(within(d).getByRole('button', { name: /^Personal Folder/ }));
    await user.click(await screen.findByRole('option', { name: 'Shared' }));
    expect(
      await within(d).findByText('Everyone in the organisation will see the copy.'),
    ).toBeVisible();
  });
});

describe('unit:boards-page-folders, the focus after a new folder', () => {
  it('stays in the search where someone types meanwhile', async () => {
    const a = api();
    const { user } = renderApp('/t/demo/boards?folder=infra', { api: a });
    await table('Boards in Infra');
    slowTree(a, 400);
    await user.click((await main()).getByRole('button', { name: 'New folder' }));
    const d = await dialog('New folder');
    await user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Redis{Enter}');
    await noDialog();
    await waitFor(async () => {
      expect((await main()).getByRole('button', { name: 'New folder' })).toHaveFocus();
    });
    const field = (await main()).getByRole('searchbox');
    await user.click(field);
    await (await main()).findByRole('link', { name: 'Redis' }, { timeout: 3000 });
    expect(field).toHaveFocus();
    // Nor later.
    fireEvent.change(field, { target: { value: 'x' } });
    await user.click((await main()).getByRole('button', { name: 'Clear the filter' }));
    await (await main()).findByRole('link', { name: 'Redis' });
    expect(field).toHaveFocus();
  });
});
