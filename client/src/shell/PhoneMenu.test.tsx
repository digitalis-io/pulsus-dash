/** The menu on a phone (#883): closed at first, a dialog from the header's button, and nothing stored. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { renderApp } from '../test/renderApp';
import { SIDEBAR_KEY } from './sidebarState';
import { WIDTH_KEY } from './sidebarWidth';

const PHONE = '(width < 480px)';

/** The window's width as the page's media query sees it; `set` crosses the breakpoint. */
function fakeWindow(phone: boolean): { set(next: boolean): void } {
  const views = new Set<() => void>();
  let now = phone;
  vi.stubGlobal('matchMedia', (media: string) => ({
    get matches() {
      return media === PHONE && now;
    },
    media,
    addEventListener: (_: string, f: () => void) => {
      if (media === PHONE) views.add(f);
    },
    removeEventListener: (_: string, f: () => void) => views.delete(f),
  }));
  return {
    set(next) {
      now = next;
      act(() => {
        for (const f of [...views]) f();
      });
    },
  };
}

// The PromQL page measures its chart host.
beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const openButton = () => screen.findByRole('button', { name: 'Open menu' });
const dialog = () => screen.queryByRole('dialog', { name: 'Menu' });

async function opened(url = '/t/demo/boards') {
  const app = renderApp(url);
  await app.user.click(await openButton());
  const sheet = await screen.findByRole('dialog', { name: 'Menu' });
  return { ...app, sheet };
}

describe('the menu on a phone', () => {
  it('is closed at first, also for somebody whose sidebar is open or wide', async () => {
    fakeWindow(true);
    localStorage.setItem(SIDEBAR_KEY, 'expanded');
    renderApp('/t/demo/boards');
    const button = await openButton();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'Open menu' })).toBe(
      button,
    );
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
    expect(dialog()).toBeNull();
  });

  it('opens as a named dialog with the focus in it; the page behind is out of reach', async () => {
    fakeWindow(true);
    const { sheet } = await opened();
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(within(sheet).getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(within(sheet).getByRole('link', { name: 'PromQL metrics' })).toBeInTheDocument();
    // Role queries leave out what is hidden from a screen reader.
    expect(screen.queryByRole('banner')).toBeNull();
    expect(screen.queryByRole('main')).toBeNull();
    // Neither the width nor a rail is there to choose.
    expect(screen.queryByRole('separator', { name: 'Sidebar width' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Collapse sidebar' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show whole names' })).toBeNull();
  });

  it('closes by its button and by Escape, and the focus returns', async () => {
    fakeWindow(true);
    const { user, sheet } = await opened();
    await user.click(within(sheet).getByRole('button', { name: 'Close menu' }));
    await waitFor(() => {
      expect(dialog()).toBeNull();
    });
    const button = await openButton();
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    await user.keyboard('{Enter}');
    await screen.findByRole('dialog', { name: 'Menu' });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(dialog()).toBeNull();
    });
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });

  it('closes when a page is chosen, also the one that is open', async () => {
    fakeWindow(true);
    const { user, router, sheet } = await opened();
    await user.click(within(sheet).getByRole('link', { name: 'PromQL metrics' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/query/promql');
    });
    await waitFor(() => {
      expect(dialog()).toBeNull();
    });
    await user.click(await openButton());
    const again = await screen.findByRole('dialog', { name: 'Menu' });
    await user.click(within(again).getByRole('link', { name: 'PromQL metrics' }));
    await waitFor(() => {
      expect(dialog()).toBeNull();
    });
  });

  it('stays open when only the page’s own address changes', async () => {
    fakeWindow(true);
    const { router } = await opened();
    await act(() => router.navigate('/t/demo/boards?from=now-6h&to=now', { replace: true }));
    expect(router.state.location.search).toContain('now-6h');
    expect(dialog()).not.toBeNull();
    // As a key in the tree does: no link is pressed.
    await act(() => router.navigate('/t/demo/admin'));
    await waitFor(() => {
      expect(dialog()).toBeNull();
    });
  });

  it('leaves what was chosen on a wide screen as it is', async () => {
    const win = fakeWindow(true);
    localStorage.setItem(SIDEBAR_KEY, 'collapsed');
    localStorage.setItem(WIDTH_KEY, '{"own":300,"fit":null}');
    const { sheet } = await opened();
    // The whole menu, not the rail.
    expect(within(sheet).getByRole('heading', { name: 'Alerts' })).toBeInTheDocument();
    win.set(false);
    expect(dialog()).toBeNull();
    expect(await screen.findByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open menu' })).toBeNull();
    expect(localStorage.getItem(SIDEBAR_KEY)).toBe('collapsed');
    expect(localStorage.getItem(WIDTH_KEY)).toBe('{"own":300,"fit":null}');
    // Narrow again: closed.
    win.set(true);
    expect(await openButton()).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it('keeps a dialog opened from the menu when the phone is turned', async () => {
    const win = fakeWindow(true);
    const { user, sheet } = await opened();
    await user.click(await within(sheet).findByRole('button', { name: 'New board or folder' }));
    await user.click(await screen.findByRole('menuitem', { name: /^New folder/ }));
    const name = await screen.findByRole('textbox', { name: /Name/ });
    await user.type(name, 'Kafka');
    win.set(false);
    expect(screen.getByRole('textbox', { name: /Name/ })).toHaveValue('Kafka');
  });

  it('keeps a dialog opened from the sidebar when the window gets narrow', async () => {
    const win = fakeWindow(false);
    const { user } = renderApp('/t/demo/boards');
    await user.click(await screen.findByRole('button', { name: 'New board or folder' }));
    await user.click(await screen.findByRole('menuitem', { name: /^New folder/ }));
    await user.type(await screen.findByRole('textbox', { name: /Name/ }), 'Kafka');
    win.set(true);
    expect(screen.getByRole('textbox', { name: /Name/ })).toHaveValue('Kafka');
    await user.keyboard('{Escape}');
    await screen.findByRole('button', { name: 'Open menu' });
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  });
});
