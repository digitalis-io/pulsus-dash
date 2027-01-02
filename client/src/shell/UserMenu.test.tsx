import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError } from '../api/types';
import { locationOf, renderApp } from '../test/renderApp';
import { seedWith } from '../test/seeds';
import { go, sessionGate } from '../app/sessionEnd';
import { t } from '../i18n/t';
import { useUnsaved } from '../state/unsaved';
import { setPatternsPref } from '../theme/chartPatterns';
import { initials, userMenuButtonLabel } from './UserMenu';

function mockMatchMedia(light: boolean): void {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('light') ? light : !light,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

/** Where a sign-out goes: a new document. */
let home: MockInstance;
beforeEach(() => {
  home = vi.spyOn(go, 'home').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('user menu', () => {
  it('shows the identity, switches theme and signs out', async () => {
    mockMatchMedia(true);
    const api = new StubApi();
    const signOut = vi.spyOn(api, 'signOut');
    localStorage.setItem('pulsus-dash.boardTree', '{}');
    const { user } = renderApp('/t/demo/boards', { api });
    await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
    // The board list shows the name too (Updated by); the menu's identity is a paragraph.
    expect(await screen.findByText('Ada Admin', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    expect(screen.getByText('Admin', { selector: 'p' })).toBeInTheDocument();

    await user.click(screen.getByRole('menuitemradio', { name: 'Light' }));
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    });
    expect(localStorage.getItem('pulsus-dash.theme')).toBe('light');

    await user.click(screen.getByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Dark' }));
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    });
    await user.click(screen.getByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'System' }));
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-theme', 'light');
    });
    expect(localStorage.getItem('pulsus-dash.theme')).toBe('system');

    await user.click(screen.getByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => {
      expect(home).toHaveBeenCalledOnce();
    });
    expect(signOut).toHaveBeenCalledExactlyOnceWith(false);
    // The device keeps how it looks; what the user did there goes.
    expect(localStorage.getItem('pulsus-dash.theme')).toBe('system');
    expect(localStorage.getItem('pulsus-dash.boardTree')).toBeNull();
  });
});

describe('user menu motion (VL-016 as amended)', () => {
  it('offers Follow system, Full and Reduced beside the theme, by keyboard, applied at once', async () => {
    mockMatchMedia(true);
    const { user } = renderApp('/t/demo/boards', { api: new StubApi() });
    const trigger = await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' });
    await user.click(trigger);
    const menu = await screen.findByRole('menu');
    // A visible section heading, as for the theme, and the three choices with Follow system checked.
    expect(within(menu).getByText('Motion')).toBeVisible();
    const group = within(menu).getByRole('group', { name: 'Motion' });
    const items = within(group).getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent)).toEqual(['Follow system', 'Full', 'Reduced']);
    expect(within(group).getByRole('menuitemradio', { name: 'Follow system' })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Keyboard: arrow to Reduced and press Enter.
    within(group).getByRole('menuitemradio', { name: 'Follow system' }).focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-motion', 'reduced');
    });
    expect(localStorage.getItem('pulsus-dash.motion')).toBe('reduced');

    await user.click(screen.getByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Full' }));
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-motion', 'full');
    });
    expect(localStorage.getItem('pulsus-dash.motion')).toBe('full');
    await user.click(screen.getByRole('button', { name: 'AA, user menu: Ada Admin' }));
    expect(await screen.findByRole('menuitemradio', { name: 'Full' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('menuitemradio', { name: 'Follow system' }));
    expect(localStorage.getItem('pulsus-dash.motion')).toBe('system');
  });
});

describe('user menu patterns (T21-003 as amended 2026-11-30)', () => {
  afterEach(() => {
    setPatternsPref('off');
  });

  it('offers Patterns on charts, off by default, and turns it on and off', async () => {
    mockMatchMedia(true);
    const { user } = renderApp('/t/demo/boards', { api: new StubApi() });
    const trigger = await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' });
    await user.click(trigger);
    const menu = await screen.findByRole('menu');
    const group = within(menu).getByRole('group', { name: 'Charts' });
    const item = within(group).getByRole('menuitemcheckbox', { name: 'Patterns on charts' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    await user.click(item);
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-patterns', 'on');
    });
    expect(localStorage.getItem('pulsus-dash.patterns')).toBe('on');
    // A toggle keeps the menu open, checked now.
    const again = await screen.findByRole('menuitemcheckbox', { name: 'Patterns on charts' });
    expect(again).toHaveAttribute('aria-checked', 'true');
    await user.click(again);
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute('data-patterns', 'off');
    });
    expect(localStorage.getItem('pulsus-dash.patterns')).toBe('off');
  });
});

describe('sign out rejected', () => {
  it('keeps the session and the shell, shows a recoverable alert, and Retry signs out', async () => {
    const api = new StubApi();
    const signOut = vi
      .spyOn(api, 'signOut')
      .mockImplementationOnce(() => Promise.reject(new ApiError('network', 'down')))
      .mockImplementation(() => Promise.resolve('out'));
    const { router, user, queryClient } = renderApp('/t/demo/boards', { api });
    await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not sign out. You are still signed in.');
    expect(locationOf(router)).toBe('/t/demo/boards?from=now-1h&to=now&refresh=off');
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(queryClient.getQueryData(['session'])).toBeDefined();
    expect(queryClient.getQueryData(['boards', 'demo'])).toBeDefined();
    const retry = within(alert).getByRole('button', { name: 'Retry' });
    await waitFor(() => {
      expect(retry).toHaveFocus();
    });

    await user.click(retry);
    await waitFor(() => {
      expect(home).toHaveBeenCalledOnce();
    });
    expect(signOut).toHaveBeenCalledTimes(2);
  });

  it('Dismiss closes the alert and returns focus to the user menu', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'signOut').mockImplementation(() =>
      Promise.reject(new ApiError('network', 'down')),
    );
    const { user } = renderApp('/t/demo/boards', { api });
    const trigger = await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' });
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe('sign out under the fixed local principal (A2, D12)', () => {
  it('hides Sign out when the session cannot sign out, and shows it when it can', async () => {
    for (const canSignOut of [false, true]) {
      const seed = seedWith();
      seed.session.canSignOut = canSignOut;
      const { user, view } = renderApp('/t/demo/boards', { api: new StubApi(seed) });
      await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
      await screen.findByRole('menuitem', { name: 'About Pulsus Dash' });
      expect(screen.queryByRole('menuitem', { name: 'Sign out' }) !== null).toBe(canSignOut);
      view.unmount();
    }
  });
});

describe('About shows the server version (A3)', () => {
  it('shows the server line only when the session has a server', async () => {
    for (const server of [{ version: '9.9.9', commit: 'abc' }, null]) {
      const seed = seedWith();
      seed.session.server = server;
      const { user, view } = renderApp('/t/demo/boards', { api: new StubApi(seed) });
      await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
      await user.click(await screen.findByRole('menuitem', { name: 'About Pulsus Dash' }));
      const dialog = await screen.findByRole('dialog', { name: 'About Pulsus Dash' });
      if (server === null) {
        expect(within(dialog).queryByText(/^Server version/)).toBeNull();
      } else {
        expect(within(dialog).getByText('Server version 9.9.9')).toBeInTheDocument();
      }
      view.unmount();
    }
  });
});

describe('user menu button label (WCAG 2.5.3, label in name)', () => {
  it('userMenuButtonLabel puts the visible initials first', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['Ada Admin', 'AA, user menu: Ada Admin'],
      ['Local user', 'LU, user menu: Local user'],
      ['grace brewster hopper', 'GB, user menu: grace brewster hopper'],
      ['Zoë', 'Z, user menu: Zoë'],
      ['   ', t('user.menu', { name: '   ' })],
    ];
    for (const [name, label] of cases) {
      expect(userMenuButtonLabel(name), name).toBe(label);
      if (initials(name) !== '') {
        expect(userMenuButtonLabel(name).startsWith(`${initials(name)},`), name).toBe(true);
      }
    }
    expect(userMenuButtonLabel('   ')).toBe('User menu:    ');
  });

  it("the avatar button's name contains its visible text", async () => {
    const seed = seedWith();
    seed.session.user.name = 'Local user';
    const { user } = renderApp('/t/demo/boards', { api: new StubApi(seed) });
    const button = await screen.findByRole('button', { name: 'LU, user menu: Local user' });
    expect(button.textContent).toBe('LU');
    expect(button.getAttribute('aria-label')).toContain('LU');
    await user.click(button);
    const menu = await screen.findByRole('menu', { name: 'LU, user menu: Local user' });
    expect(menu.getAttribute('aria-labelledby')?.split(' ')).toContain(button.id);
  });
});

describe('unsaved changes and signing out (#60)', () => {
  it('asks first, and Stay keeps the page', async () => {
    const api = new StubApi();
    const signOut = vi.spyOn(api, 'signOut');
    const { user } = renderApp('/t/demo/boards', { api });
    const trigger = await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' });
    const { unmount } = render(<Draft />);
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out everywhere' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sign out?' });
    expect(dialog).toHaveTextContent(t('user.leaveUnsaved'));
    await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(signOut).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });

    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out everywhere' }));
    await user.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    await waitFor(() => {
      expect(home).toHaveBeenCalledOnce();
    });
    expect(signOut).toHaveBeenCalledExactlyOnceWith(true);
    unmount();
  });
});

function Draft() {
  useUnsaved(true);
  return null;
}

describe('signing out of a page whose session is somebody else’s (#60)', () => {
  it('leaves it, and touches nothing of theirs', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'signOut').mockResolvedValue('others');
    const { user } = renderApp('/t/demo/boards', { api });
    await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
    localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'Ben’s');
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => {
      expect(home).toHaveBeenCalledOnce();
    });
    expect(localStorage.getItem('pulsus-dash.alerts.ownerTeam')).toBe('Ben’s');
  });
});

describe('change password (#60)', () => {
  const answer = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
  const refuse = (status: number, error: object): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify({ error }), { status }));
  const open = async () => {
    vi.stubGlobal('fetch', answer.mockReset());
    const { user } = renderApp('/t/demo/boards', { api: new StubApi() });
    await user.click(await screen.findByRole('button', { name: 'AA, user menu: Ada Admin' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change password…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change password' });
    const field = (name: string) => within(dialog).findByLabelText(name);
    await user.type(await field('Current password'), 'old one');
    return { user, field, send: () => user.keyboard('{Enter}') };
  };

  it('sends both once they agree, and says what has happened', async () => {
    const { user, field, send } = await open();
    await user.type(await field('New password'), 'a new long one');
    await user.type(await field('New password again'), 'another{Enter}');
    expect(await screen.findByText('The two passwords aren’t the same.')).toBeInTheDocument();
    expect(answer).not.toHaveBeenCalled();
    await user.clear(await field('New password again'));
    await user.type(await field('New password again'), 'a new long one');
    answer.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await send();
    expect(await screen.findByRole('dialog', { name: 'Password changed' })).toBeInTheDocument();
    const [path, init] = answer.mock.calls[0] ?? [];
    expect(path).toBe('/auth/password/change');
    expect(JSON.parse(init?.body as string)).toEqual({ current: 'old one', new: 'a new long one' });
    expect(init?.headers).toMatchObject({ 'X-Pulsus-User': 'local' });
  });

  it('when the session is over nothing typed stays beneath the cover', async () => {
    const shut = vi.spyOn(sessionGate, 'shut').mockImplementation(() => undefined);
    const { user, field, send } = await open();
    await user.type(await field('New password'), 'x');
    await user.type(await field('New password again'), 'x');
    answer.mockReturnValueOnce(
      refuse(401, { code: 'unauthenticated', hint: { reason: 'user_changed' } }),
    );
    await send();
    await waitFor(() => {
      expect(shut).toHaveBeenCalledExactlyOnceWith('user_changed');
    });
    expect(await field('Current password')).toHaveValue('');
    expect(await field('New password')).toHaveValue('');
  });

  it('after too many wrong ones it says how long to wait', async () => {
    const { user, field, send } = await open();
    await user.type(await field('New password'), 'a new long one');
    await user.type(await field('New password again'), 'a new long one');
    answer.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { hint: { reason: 'sign_in.throttled' } } }), {
        status: 429,
        headers: { 'Retry-After': '900' },
      }),
    );
    await send();
    expect(
      await screen.findByText(/Too many wrong passwords\. Try again in 15 minutes\./),
    ).toBeInTheDocument();
  });

  it('a refusal is at its field', async () => {
    const { user, field, send } = await open();
    await user.type(await field('New password'), 'short');
    await user.type(await field('New password again'), 'short');
    answer.mockReturnValueOnce(
      refuse(400, { fields: [{ pointer: '/current', message_key: 'password.wrong' }] }),
    );
    await send();
    expect(await screen.findByText('That isn’t your current password.')).toBeInTheDocument();
    expect(await field('Current password')).toHaveFocus();
    answer.mockReturnValueOnce(
      refuse(400, { fields: [{ pointer: '/new', message_key: 'password.weak.length' }] }),
    );
    await send();
    expect(await screen.findByText('Use 12 to 128 characters.')).toBeInTheDocument();
    expect(await field('New password')).toHaveFocus();
  });
});
