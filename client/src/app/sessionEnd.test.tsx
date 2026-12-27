/**
 * What an open page does when its session ends (#60). The module is the page's own, so each test takes it
 * anew; the server is `answers`.
 */
import { QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_CHANNEL } from '../signin/channel';
import { text } from '../signin/text';

const refused = (reason: string): Response =>
  new Response(
    JSON.stringify({ error: { code: 'unauthenticated', message: '', hint: { reason } } }),
    {
      status: 401,
    },
  );

/** What the server knows: who is signed in in this browser, or null; `off`: sign-in is off. */
let who: string | null = 'ada';
let sent: { path: string; user: string | null; method: string }[] = [];

function server(input: string | Request, init: RequestInit = {}): Promise<Response> {
  const url = typeof input === 'string' ? input : input.url;
  const path = new URL(url, 'http://localhost').pathname;
  const headers = typeof input === 'string' ? new Headers(init.headers) : input.headers;
  const method = (typeof input === 'string' ? init.method : input.method) ?? 'GET';
  const user = headers.get('X-Pulsus-User');
  if (path === '/auth/options')
    return Promise.resolve(new Response(JSON.stringify({ sign_in: who !== 'local', ready: true })));
  if (path === '/auth/password') {
    const { email } = JSON.parse(init.body as string) as { email: string };
    who = email.split('@')[0] ?? '';
    return Promise.resolve(new Response(JSON.stringify({ user_id: who })));
  }
  if (who === null) return Promise.resolve(refused('signed_out'));
  if (user !== null && user !== who) return Promise.resolve(refused('user_changed'));
  sent.push({ path, user, method });
  return Promise.resolve(new Response(JSON.stringify({ principal: { id: who } })));
}

let left: (() => void)[] = [];
async function page(user: string | null, form = true) {
  vi.resetModules();
  // The chunk of the form can be gone, after a release.
  if (form) vi.doUnmock('../signin/veil');
  else
    vi.doMock('../signin/veil', () => {
      throw new Error('404');
    });
  const end = await import('./sessionEnd');
  const { useUnsaved } = await import('../state/unsaved');
  const reload = vi.spyOn(end.go, 'reload').mockImplementation(() => undefined);
  const home = vi.spyOn(end.go, 'home').mockImplementation(() => undefined);
  const client = new QueryClient();
  // The pages of the tests before are other tabs, to this one.
  left.push(end.sessionGate.end);
  end.installSession(client);
  if (user !== null) {
    end.sessionGate.become(user);
    client.setQueryData(['session'], { user: { id: user, name: 'Ada', email: 'ada@example.org' } });
  }
  function Draft() {
    useUnsaved(true);
    return <button type="button">Draft</button>;
  }
  const draft = (): void => {
    const { unmount } = render(<Draft />);
    left.push(unmount);
    screen.getByRole('button', { name: 'Draft' }).focus();
  };
  const call = (path = '/api/save', method = 'PUT') =>
    end.sessionGate.fetch(new Request(`http://localhost${path}`, { method }));
  return { end, reload, home, client, draft, call, user: userEvent.setup() };
}
const cover = (): Element | null => document.querySelector('[data-page-cover]');
const ended = async (p: Promise<unknown>, ms = 350): Promise<boolean> =>
  Promise.race([p.then(() => true), new Promise<false>((r) => setTimeout(r, ms, false))]);
/** Another tab of the browser. */
const otherTab = (user: string | null): void => {
  const c = new BroadcastChannel(SESSION_CHANNEL);
  c.postMessage({ user });
  setTimeout(() => {
    c.close();
  }, 100);
};

beforeEach(() => {
  who = 'ada';
  sent = [];
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('fetch', server);
});
afterEach(() => {
  act(() => {
    for (const f of left) f();
  });
  left = [];
  for (const el of document.body.querySelectorAll('[data-page-cover]')) el.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('unit:session-end', () => {
  it('without unsaved changes the page reloads, but not again and again', async () => {
    const a = await page('ada');
    who = null;
    expect(await ended(a.call())).toBe(false);
    expect(a.reload).toHaveBeenCalledOnce();
    expect(cover()).toBeNull();
    // Reloaded, and refused again at once.
    const b = await page('ada');
    void b.call();
    await waitFor(() => {
      expect(cover()).not.toBeNull();
    });
    expect(b.reload).not.toHaveBeenCalled();
  });

  it('with unsaved changes it is covered; the same person carries on, and the save goes out once', async () => {
    const p = await page('ada');
    p.draft();
    const refresh = vi.spyOn(p.client, 'invalidateQueries');
    who = null;
    const save = p.call();
    const password = await screen.findByLabelText('Password');
    expect(password).toHaveFocus();
    expect(screen.getByRole('heading', { name: text.outTitle })).toBeInTheDocument();
    expect(screen.getByLabelText('E-mail')).toHaveValue('ada@example.org');
    const draft = screen.getByRole('button', { name: 'Draft', hidden: true });
    expect(draft.closest('[inert]')).not.toBeNull();
    expect(sent).toEqual([]);

    await p.user.type(password, 'secret{Enter}');
    expect((await save).status).toBe(200);
    expect(sent).toEqual([{ path: '/api/save', user: 'ada', method: 'PUT' }]);
    expect(cover()).toBeNull();
    expect(draft.closest('[inert]')).toBeNull();
    expect(draft).toHaveFocus();
    expect(refresh).toHaveBeenCalledOnce();
    expect(p.reload).not.toHaveBeenCalled();
  });

  it('the page’s keys don’t hear what is typed into the cover', async () => {
    const p = await page('ada');
    p.draft();
    who = null;
    void p.call();
    const password = await screen.findByLabelText('Password');
    const key = vi.fn();
    window.addEventListener('keydown', key);
    await p.user.type(password, 'E');
    window.removeEventListener('keydown', key);
    expect(password).toHaveValue('E');
    expect(key).not.toHaveBeenCalled();
  });

  it('what is added to the page beneath stays beneath', async () => {
    const p = await page('ada');
    p.draft();
    who = null;
    void p.call();
    await screen.findByLabelText('Password');
    const late = document.createElement('div');
    document.body.append(late);
    await waitFor(() => {
      expect(late).toHaveAttribute('inert');
    });
    late.remove();
  });

  it('somebody else in another tab: nothing goes out as them, and leaving asks first', async () => {
    const p = await page('ada');
    p.draft();
    who = 'ben';
    void p.call();
    expect(await screen.findByRole('heading', { name: text.changedTitle })).toBeInTheDocument();
    expect(sent).toEqual([]);
    await p.user.click(screen.getByRole('button', { name: text.other }));
    expect(
      screen.getByText('Ada’s unsaved changes on this page will be lost.'),
    ).toBeInTheDocument();
    expect(p.reload).not.toHaveBeenCalled();
    await p.user.click(screen.getByRole('button', { name: text.discardGo }));
    expect(p.reload).toHaveBeenCalledOnce();
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('sign-in was turned on: whoever signs in takes the page over', async () => {
    const p = await page('local');
    p.draft();
    who = null;
    const save = p.call();
    expect(await screen.findByRole('heading', { name: text.onTitle })).toBeInTheDocument();
    const email = screen.getByLabelText('E-mail');
    expect(email).toHaveValue('');
    expect(email).toHaveFocus();
    await p.user.type(email, 'ben@example.org');
    await p.user.type(screen.getByLabelText('Password'), 'secret{Enter}');
    expect((await save).status).toBe(200);
    expect(sent).toEqual([{ path: '/api/save', user: 'ben', method: 'PUT' }]);
    expect(p.end.sessionGate.user()).toBe('ben');
    expect(localStorage.getItem('pulsus-dash.user')).toBe('ben');
  });

  it('sign-in was turned off: on as the local user', async () => {
    const p = await page('ada');
    p.draft();
    who = 'local';
    const save = p.call();
    await p.user.click(await screen.findByRole('button', { name: text.offGo }));
    expect((await save).status).toBe(200);
    expect(sent).toEqual([{ path: '/api/save', user: 'local', method: 'PUT' }]);
    expect(localStorage.getItem('pulsus-dash.user')).toBeNull();
  });

  it('a page whose first call is refused shows the form and reloads once, after signing in', async () => {
    const p = await page(null);
    who = null;
    void p.call('/api/dash/v1/bootstrap', 'GET');
    await p.user.type(await screen.findByLabelText('E-mail'), 'ada@example.org');
    expect(screen.getByRole('heading', { name: text.title })).toBeInTheDocument();
    expect(p.reload).not.toHaveBeenCalled();
    await p.user.type(screen.getByLabelText('Password'), 'secret{Enter}');
    await waitFor(() => {
      expect(p.reload).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([]);
  });

  it('the other tabs: signed out, back again, and somebody else', async () => {
    const p = await page('ada');
    p.draft();
    who = null;
    otherTab(null);
    expect(await screen.findByRole('heading', { name: text.outTitle })).toBeInTheDocument();
    who = 'ada';
    otherTab('ada');
    await waitFor(() => {
      expect(cover()).toBeNull();
    });
    otherTab('ada');
    await ended(
      Promise.reject(new Error()).catch(() => new Promise(() => undefined)),
      50,
    );
    expect(cover()).toBeNull();
    otherTab('ben');
    expect(await screen.findByRole('heading', { name: text.changedTitle })).toBeInTheDocument();
  });

  it('the page of everybody hears nothing of it while sign-in is off', async () => {
    const p = await page('local');
    who = 'local';
    otherTab(null);
    otherTab('ada');
    expect(await ended(p.call())).toBe(true);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(p.reload).not.toHaveBeenCalled();
    expect(cover()).toBeNull();
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  });

  it.each([
    ['ada', 'ada', 'ada'],
    ['local', 'ben', 'ben'],
    ['ada', 'local', 'local'],
  ])('without the form, a page of %s goes on once %s is there', async (mine, then, sentAs) => {
    const p = await page(mine, false);
    p.draft();
    who = null;
    const save = p.call();
    const go = await screen.findByRole('button', { name: 'Continue' });
    await p.user.click(go);
    expect(await ended(save, 50)).toBe(false);
    who = then;
    await p.user.click(await screen.findByRole('button', { name: 'Continue' }));
    expect((await save).status).toBe(200);
    expect(sent.at(-1)).toEqual({ path: '/api/save', user: sentAs, method: 'PUT' });
    expect(cover()).toBeNull();
    expect(p.reload).not.toHaveBeenCalled();
  });

  it('without the form, Ada’s page doesn’t go on as Ben', async () => {
    const p = await page('ada', false);
    p.draft();
    who = 'ben';
    const save = p.call();
    await p.user.click(await screen.findByRole('button', { name: 'Continue' }));
    expect(await ended(save)).toBe(false);
    expect(cover()).not.toBeNull();
    expect(sent.filter((s) => s.path === '/api/save')).toEqual([]);
  });

  it('back from the browser’s memory a user’s page reloads', async () => {
    const p = await page('ada');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(p.reload).toHaveBeenCalledOnce();
  });

  it('signing out: a late answer writes nothing, the other tabs hear it', async () => {
    const p = await page('ada');
    const heard = vi.fn();
    const c = new BroadcastChannel(SESSION_CHANNEL);
    c.onmessage = (e: MessageEvent) => {
      heard(e.data);
    };
    const write = vi.fn();
    void p.call().then(write);
    p.end.leaveSignedOut();
    expect(p.home).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(heard).toHaveBeenCalledExactlyOnceWith({ user: null });
    });
    localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'written late');
    window.dispatchEvent(new Event('pagehide'));
    expect(localStorage.getItem('pulsus-dash.alerts.ownerTeam')).toBeNull();
    expect(write).not.toHaveBeenCalled();
    c.close();
  });
});
