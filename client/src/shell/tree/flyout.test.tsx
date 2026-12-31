/** `unit:board-tree-flyout` (#877 part 4): the boards beside the collapsed menu. */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, current, dialog, names, noDialog, row } from '../../test/boardTree';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';
import { SIDEBAR_KEY } from '../sidebarState';

beforeEach(() => {
  installResizeObserver();
  localStorage.setItem(SIDEBAR_KEY, 'collapsed');
});

const icon = () =>
  within(screen.getByRole('navigation', { name: 'Main' })).findByRole('button', { name: 'Boards' });
const field = () => screen.findByRole('searchbox', { name: 'Filter boards' });

async function open(url = '/t/demo/admin') {
  const app = renderApp(url, { api: api() });
  await screen.findByRole('navigation', { name: 'Main' });
  await app.user.click(await icon());
  return { ...app, flyout: await screen.findByRole('dialog', { name: 'Boards' }) };
}

describe('unit:board-tree-flyout', () => {
  it('opens from the icon with the filter focused; Escape clears it, then goes back to the icon', async () => {
    const { user } = await open();
    await waitFor(async () => {
      expect(await field()).toHaveFocus();
    });
    expect(names()).toEqual(['Shared', 'Infra', 'Shop', 'Overview', 'Payments', 'Personal']);
    await user.keyboard('car');
    await waitFor(() => {
      expect(names()).toEqual(['Shared', 'Shop', 'Carts', 'Personal']);
    });
    await user.keyboard('{Escape}');
    expect(await field()).toHaveValue('');
    expect(await field()).toHaveFocus();
    await user.keyboard('{Escape}');
    await noDialog();
    await waitFor(async () => {
      expect(await icon()).toHaveFocus();
    });
  });

  it('its × clears the filter and leaves the focus in it', async () => {
    const { user, flyout } = await open();
    await user.type(await field(), 'car');
    await user.tab();
    expect(within(flyout).getByRole('button', { name: 'Clear the filter' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await field()).toHaveValue('');
    expect(await field()).toHaveFocus();
  });

  it('type, Enter: the board opens and the flyout goes', async () => {
    const { user, router } = await open();
    await waitFor(async () => {
      expect(await field()).toHaveFocus();
    });
    await user.keyboard('carts{Enter}');
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/carts');
    });
    await noDialog();
  });

  it('↓ goes to the rows, ↑ from the first back to the filter', async () => {
    const { user } = await open();
    await waitFor(async () => {
      expect(await field()).toHaveFocus();
    });
    await user.keyboard('{ArrowDown}');
    expect(row('Shared')).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(await field()).toHaveFocus();
  });

  it('has a link to the Boards page, which closes it', async () => {
    const { user, router, flyout } = await open();
    await user.click(await within(flyout).findByRole('link', { name: 'Boards' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/boards');
    });
    await noDialog();
    expect(current()).toEqual(['']);
  });

  it('its link closes it also on the Boards page itself', async () => {
    const { user, flyout } = await open('/t/demo/boards');
    await user.click(await within(flyout).findByRole('link', { name: 'Boards' }));
    await noDialog();
    await waitFor(async () => {
      expect(await icon()).toHaveFocus();
    });
  });

  it('marks the board in it and not the icon; closed, the icon', async () => {
    const { user } = await open('/t/demo/board/lag');
    await waitFor(() => {
      expect(row('Lag')).toHaveAttribute('aria-current', 'page');
    });
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    await user.keyboard('{Escape}');
    await noDialog();
    await waitFor(async () => {
      expect(await icon()).toHaveAttribute('aria-current', 'page');
    });
  });

  it('a dialog asked for in it leaves it open', async () => {
    const { user, flyout } = await open();
    const more = await within(flyout).findByRole('button', { name: 'Actions for Overview' });
    await user.click(more);
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const d = await dialog('Rename board');
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Rename board' })).toBeNull();
    });
    expect(screen.getByRole('dialog', { name: 'Boards' })).toBeInTheDocument();
    await waitFor(() => {
      expect(row('Overview')).toHaveFocus();
    });
  });
});
