/** `unit:audit-page` (#992, ENT-018): the log by day, its filters, what a row opens, and what is said when something can't be read or exported. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditList } from '../../../api/audit';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import { NO_AUDIT_FILTER } from '../../../state/useAuditParams';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';
import { seedWith } from '../../../test/seeds';

let now = T;
const MONTH = '?from=now-30d&to=now&refresh=off';
let close = (): void => undefined;
beforeEach(() => {
  installResizeObserver();
  now = T;
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

async function start(query = '', o: { off?: boolean; permissions?: string[] } = {}) {
  const seed = seedWith();
  if (o.off === true) seed.session.canSignOut = false;
  if (o.permissions !== undefined) seed.session.permissions = o.permissions;
  const api = new StubApi(seed, () => T);
  const store = await api.audit();
  const list = vi.spyOn(store, 'list');
  const entry = vi.spyOn(store, 'entry');
  return {
    api,
    store,
    list,
    entry,
    open: () => {
      const app = renderApp(`/t/demo/admin/audit${MONTH}${query}`, { api, now: () => now });
      close = app.view.unmount;
      return app;
    },
  };
}
async function open(query = '', o = {}) {
  const s = await start(query, o);
  const app = s.open();
  await screen.findByRole('region', { name: /Changes, newest first/ });
  return { ...s, ...app };
}
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-entry]')];
const row = (text: string | RegExp): HTMLElement => {
  const el = rows().find((r) => within(r).queryAllByText(text).length > 0);
  if (el === undefined) throw new Error(`no row ${String(text)}`);
  return el;
};
type Hand = ReturnType<typeof renderApp>['user'];
async function unfold(user: Hand, r: HTMLElement): Promise<void> {
  await user.click(within(r).getByRole('button', { name: /^Show what changed/ }));
  await within(r).findByRole('button', { name: 'Only this' });
}
async function pick(user: Hand, chip: RegExp, option: string) {
  await user.click(screen.getByRole('button', { name: chip }));
  await user.click(await screen.findByRole('option', { name: option }));
}
const failure = (reason?: string) =>
  new ApiError('unavailable', 'x', reason === undefined ? {} : { detail: { hint: { reason } } });

describe('unit:audit-page: the list', () => {
  it('says who did what, by day, and the one or two things that matter most', async () => {
    const { list } = await open();
    const days = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(days.slice(0, 3)).toEqual(['Today', 'Yesterday', '17 Nov']);
    expect(rows()[0]).toHaveTextContent(/Changed the board Service overview.*and 2 more.*You12:59/);
    expect(row('Changed the user Ben Falk')).toHaveTextContent('from Viewer to Editor');
    expect(row('Changed the contact point Payments on call')).toHaveTextContent('terraform');
    expect(row('Deleted the board Old capacity')).toHaveTextContent('Ben Falk');
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]?.[1]).toEqual({ fromMs: T - 30 * 86_400_000, toMs: null });
  });

  it('reads older ones when asked, each once, and says so when it can’t', async () => {
    const { user, list } = await open();
    expect(rows()).toHaveLength(50);
    const last = rows()[49]?.dataset['entry'];
    list.mockRejectedValueOnce(failure());
    await user.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByText('Older changes can’t be read now.')).toBeInTheDocument();
    expect(rows()).toHaveLength(50);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(rows().length).toBeGreaterThan(50);
    });
    expect(list.mock.calls.at(-1)?.[2]).toBe(last);
    const ids = rows().map((r) => r.dataset['entry']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  it('asks again on Refresh, once, and has what was done since', async () => {
    const { user, list } = await open();
    now += 60_000;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2);
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]?.[1]).toEqual({ fromMs: now - 30 * 86_400_000, toMs: null });
  });

  it('reads a time in the past to its end', async () => {
    const { open: go, list } = await start();
    const { router } = go();
    const iso = (ms: number) => new Date(ms).toISOString();
    const [from, to] = [T - 3 * 86_400_000, T - 86_400_000];
    await act(() => router.navigate(`/t/demo/admin/audit?from=${iso(from)}&to=${iso(to)}`));
    await waitFor(() => {
      expect(list.mock.calls.at(-1)?.[1]).toEqual({ fromMs: from, toMs: to });
    });
  });

  it.each([
    [undefined, 'The audit log can’t be read now.'],
    ['audit.slow', 'Reading the audit log took too long. Choose a shorter time.'],
  ])('says why there is no list (%s), and reads it again', async (reason, says) => {
    const { open: go, list } = await start();
    list.mockRejectedValueOnce(failure(reason));
    const { user } = go();
    expect(await screen.findByText(says)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findAllByText('Changed the board Service overview');
    expect(screen.queryByText(says)).toBeNull();
  });

  it('keeps the list when it can’t be read again, and says that it may be old', async () => {
    const { user, list } = await open();
    list.mockRejectedValue(failure());
    now += 60_000;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect(await screen.findByText(/What you see may be old/)).toBeInTheDocument();
    expect(rows()).toHaveLength(50);
    // Older ones would only seem to mend it.
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    list.mockRestore();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Show older' })).toBeInTheDocument();
    expect(screen.queryByText(/What you see may be old/)).toBeNull();
  });

  it('follows the header’s own refresh, but not while an entry is open or older ones are read', async () => {
    const { user, list, clock } = await open();
    const tick = () =>
      act(async () => {
        now += 60_000;
        clock.tick();
        await new Promise((r) => setTimeout(r, 20));
      });
    await tick();
    expect(list).toHaveBeenCalledTimes(2);
    const r = row('Renamed the folder Payments');
    await unfold(user, r);
    await tick();
    expect(list).toHaveBeenCalledTimes(2);
    await user.click(within(r).getByRole('button', { name: /^Hide what changed/ }));
    await user.click(screen.getByRole('button', { name: 'Show older' }));
    await waitFor(() => {
      expect(rows().length).toBeGreaterThan(50);
    });
    await tick();
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe('unit:audit-page: the filters', () => {
  it('asks the server once for each, and has them in the address', async () => {
    const { user, router, list } = await open();
    await pick(user, /^Who /, 'terraform');
    await pick(user, /^Change /, 'Changed');
    await pick(user, /^Kind /, 'Contact points');
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    expect(locationOf(router)).toBe(
      '/t/demo/admin/audit?from=now-30d&to=now&refresh=off&actor=s-terraform&change=change&kind=contact_point',
    );
    expect(list).toHaveBeenCalledTimes(4);
    await pick(user, /^Who /, 'All');
    expect(locationOf(router)).not.toContain('actor');
    await act(() => router.navigate(-1));
    expect(screen.getByRole('button', { name: /^Who / })).toHaveTextContent('terraform');
  });

  it('shows only one thing, one person or one token, and everything again', async () => {
    const { user, router } = await open();
    await unfold(user, row('Changed the alert rule Checkout error ratio'));
    await user.click(screen.getByRole('button', { name: 'Only this' }));
    expect(locationOf(router)).toContain('resource=alert_rule%3Ar-1');
    expect(locationOf(router)).not.toContain('entry');
    expect(await screen.findByText('the alert rule Checkout error ratio')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Show everything again' }));
    expect(locationOf(router)).not.toContain('resource');
    // A board by its own id: its address can go to another.
    await unfold(user, await waitFor(() => row('Changed the board Service overview')));
    await user.click(screen.getByRole('button', { name: 'Only this' }));
    expect(locationOf(router)).toContain('subject=own-svc-overview');
    await user.click(await screen.findByRole('button', { name: 'Show everything again' }));
    await unfold(user, await waitFor(() => row('Deleted the board Old capacity')));
    await user.click(await screen.findByRole('button', { name: 'Only Ben Falk' }));
    expect(locationOf(router)).toContain('actor=u-ben');
  });

  it('names the token and somebody who is gone by the entries that are there', async () => {
    const { user, router } = await open('&token=t-prod&actor=s-terraform');
    expect(screen.getByText('production')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Show everything again' }));
    expect(locationOf(router)).not.toContain('token');
  });

  it('says for which time nothing was found, and shows everything on request', async () => {
    const { open: go, list, store } = await start('&kind=secret&change=delete');
    const { user, router } = go();
    expect(await screen.findByText(/^Nobody did this between 20 Oct.* and /)).toBeInTheDocument();
    // Nobody knows yet whether there is something: it doesn't say that there is nothing.
    let answer: (l: AuditList) => void = () => undefined;
    const all = await store.list(NO_AUDIT_FILTER, { fromMs: 0, toMs: null });
    list.mockImplementationOnce(() => new Promise<AuditList>((r) => (answer = r)));
    await user.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(await screen.findByText('Loading the audit log…')).toBeInTheDocument();
    expect(screen.queryByText(/^(Nobody|Nothing)/)).toBeNull();
    act(() => {
      answer(all);
    });
    await waitFor(() => {
      expect(rows()).toHaveLength(50);
    });
    expect(screen.getByRole('group', { name: 'What was found' })).toHaveFocus();
    expect(locationOf(router)).toBe('/t/demo/admin/audit?from=now-30d&to=now&refresh=off');
  });

  it('says that the address is wrong, and offers everything', async () => {
    const { open: go, list } = await start('&actor=abc');
    list.mockRejectedValueOnce(new ApiError('invalid', 'x'));
    const { user } = go();
    expect(await screen.findByText(/isn’t a filter of the audit log/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show everything' }));
    await waitFor(() => {
      expect(rows()).toHaveLength(50);
    });
  });

  it('keeps the focus on the list when a button goes that had it', async () => {
    const { user, router } = await open();
    const found = screen.getByRole('group', { name: 'What was found' });
    await unfold(user, row('Changed the alert rule Checkout error ratio'));
    screen.getByRole('button', { name: 'Only this' }).focus();
    await user.keyboard('{Enter}');
    expect(found).toHaveFocus();
    (await screen.findByRole('button', { name: 'Show everything again' })).focus();
    await user.keyboard('{Enter}');
    expect(found).toHaveFocus();
    expect(locationOf(router)).not.toContain('resource');
    (await screen.findByRole('button', { name: 'Show older' })).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    });
    expect(found).toHaveFocus();
  });

  it('drops an answer that comes after the next filter was chosen', async () => {
    const { user, list, store } = await open();
    let late: (l: AuditList) => void = () => undefined;
    const old = await store.list(NO_AUDIT_FILTER, { fromMs: 0, toMs: T });
    list.mockImplementationOnce(() => new Promise<AuditList>((r) => (late = r)));
    await pick(user, /^Kind /, 'Folders');
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /Changes/ })).toHaveAttribute('aria-busy', 'true');
    });
    await pick(user, /^Kind /, 'Users');
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    await act(async () => {
      late(old);
      await Promise.resolve();
    });
    expect(rows()).toHaveLength(3);
  });
});

describe('unit:audit-page: a row', () => {
  it('opens with the exact change and where it came from, and stays in the address', async () => {
    const { user, router, entry } = await open();
    const r = row('Changed the alert rule Checkout error ratio');
    await unfold(user, r);
    await within(r).findByText('Severity: from SEV3 to SEV2');
    expect(r).toHaveTextContent('Condition › value is now 0.05');
    expect(r).toHaveTextContent('Annotations › runbook was removed');
    expect(r).toHaveTextContent(/When19 Nov 2026, 12:42:00.*From198\.51\.100\.24.*Idr-1.*Request/);
    expect(within(r).getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      '/t/demo/alerts/rules/r-1?from=now-30d&to=now&refresh=off',
    );
    expect(entry).toHaveBeenCalledTimes(1);
    expect(locationOf(router)).toContain(`entry=${r.dataset['entry'] ?? ''}`);
    await user.click(within(r).getByRole('button', { name: /^Hide what changed/ }));
    expect(locationOf(router)).not.toContain('entry');
  });

  it('has a board’s changes in the words of its history, without asking', async () => {
    const { user, entry } = await open();
    const r = row('Changed the board Service overview');
    await unfold(user, r);
    expect(within(r).getAllByText('Added Queue depth')).not.toHaveLength(0);
    expect(entry).not.toHaveBeenCalled();
  });

  it('shows the entry of a link that isn’t among the newest, and closes it', async () => {
    const s = await start();
    const old = await s.store.list(NO_AUDIT_FILTER, { fromMs: 0, toMs: T - 20 * 86_400_000 });
    const id = old.items[0]?.id ?? '';
    const app = renderApp(`/t/demo/admin/audit${MONTH}&entry=${id}`, {
      api: s.api,
      now: () => now,
    });
    close = app.view.unmount;
    const linked = await screen.findByRole('region', { name: 'The entry of this address' });
    expect(await within(linked).findByRole('button', { name: 'Only this' })).toBeInTheDocument();
    expect(linked).toHaveTextContent(/29 Oct|30 Oct/);
    expect(s.entry).toHaveBeenCalledWith(id, expect.anything());
    await app.user.click(within(linked).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'The entry of this address' })).toBeNull();
    });
    expect(locationOf(app.router)).not.toContain('entry');
  });

  it.each([
    [new ApiError('notFound', 'x'), /^It isn’t there/],
    [failure(), /^This entry can’t be read now/],
  ])('says when the entry of a link can’t be shown', async (e, says) => {
    const s = await start('&entry=77');
    s.entry.mockRejectedValue(e);
    s.open();
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(rows()).toHaveLength(50);
  });

  it('opens a board at the time that it was saved with', async () => {
    const { user, router } = await open();
    const r = row('Changed the board Service overview');
    await unfold(user, r);
    await user.click(within(r).getByRole('link', { name: 'Open' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/board/svc-overview');
    });
    expect(router.state.location.state).toMatchObject({ applySavedTime: true });
  });

  it('tells of somebody’s Personal area in full, whose it is, and opens it to them alone', async () => {
    const { user } = await open();
    const board = row('Made the board Salary costs');
    expect(board).toHaveTextContent('now in the Personal area of Ben Falk');
    await unfold(user, board);
    await within(board).findByText('Title: Salary costs');
    expect(board).toHaveTextContent('Now in the Personal area ofBen Falk');
    expect(within(board).queryByRole('link', { name: 'Open' })).toBeNull();
    // Beside what was changed too: most entries of a board have that.
    const save = row('Changed the board Salary costs');
    expect(save).toHaveTextContent(/By team.*and 1 more.*now in the Personal area of Ben Falk/);
    // From before the log told it.
    const query = row('Changed the query Who signed in late');
    await unfold(user, query);
    expect(query).toHaveTextContent('The log has nothing more about it.');
  });

  it('says why a silence isn’t shown, also when it is withheld only since the list was read', async () => {
    const { user, entry, store } = await open();
    const silences = (): HTMLElement[] =>
      rows().filter((r) => /Made a silence/.test(r.textContent));
    const last = silences().at(-1);
    if (last === undefined) throw new Error('no silence');
    await unfold(user, last);
    expect(last).toHaveTextContent('Save the redaction policy again, and it is back.');
    expect(entry).not.toHaveBeenCalled();
    const r = row(/^Made a silence/);
    // As the server has it: no diff, and the reason is withheld.
    entry.mockResolvedValueOnce({
      ...(await store.entry(r.dataset['entry'] ?? '')),
      diff: undefined,
      withheld: true,
    });
    await unfold(user, r);
    await within(r).findByText(/it can’t be masked now/);
    expect(r).not.toHaveTextContent('nothing more about it');
  });

  it('says of refused attempts when, why and from where, without asking', async () => {
    const { user, entry } = await open();
    const r = row('1,412 sign-ins as Ben Falk were refused');
    expect(r).toHaveAttribute('data-kind', 'refused');
    await unfold(user, r);
    expect(r).toHaveTextContent(/Too many attempts: 1,403.*at least 1,390.*other addresses/);
    expect(entry).not.toHaveBeenCalled();
    // Nobody has the e-mail or the token: there is nothing to show more of.
    const unknown = row('40 requests with an unknown token were refused');
    await user.click(within(unknown).getByRole('button', { name: /^Show what changed/ }));
    await within(unknown).findByText('Unknown token: 40');
    expect(within(unknown).queryByRole('button', { name: /^Only/ })).toBeNull();
  });

  it('says so when the exact change can’t be read, and keeps the rest', async () => {
    const { user, entry } = await open();
    entry.mockRejectedValue(failure());
    const r = row('Renamed the folder Payments');
    await unfold(user, r);
    expect(await within(r).findByRole('alert')).toHaveTextContent('This can’t be read now.');
    expect(within(r).getByRole('button', { name: 'Only this' })).toBeInTheDocument();
  });

  it('shows text as text, whatever somebody typed', async () => {
    const s = await start();
    const name = '<img src=x onerror=alert(1)>';
    s.store.reset([
      {
        minutesAgo: 1,
        by: { kind: 'user', id: 'u-x', name },
        action: 'folder.rename',
        on: 'folder:f',
        name,
        exists: true,
        diff: [{ op: 'replace', path: '/title', value: name }],
      },
    ]);
    const { user } = s.open();
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    await unfold(user, row(`Renamed the folder ${name}`));
    expect(await screen.findByText(`Title is now ${name}`)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('unit:audit-page: who may', () => {
  it('asks for nothing without the permission', async () => {
    const { open: go, list } = await start('', { permissions: ['board.write', 'user.manage'] });
    go();
    expect(await screen.findByText(/This page needs the role Admin/)).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it('says while sign-in is off that everybody is the local user, and asks for no people', async () => {
    const { user, api } = await open('', { off: true });
    const people = vi.spyOn(api, 'users');
    expect(
      screen.getByText('Sign-in is off: what is done now is by Local user.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Who / })).toBeNull();
    await unfold(user, row('Deleted the board Old capacity'));
    await user.click(screen.getByRole('button', { name: 'Only Ben Falk' }));
    expect(await screen.findByRole('button', { name: /^Who Ben Falk/ })).toBeInTheDocument();
    expect(people).not.toHaveBeenCalled();
  });
});

describe('unit:audit-page: the export', () => {
  const saved: { name: string; file: Blob }[] = [];
  beforeEach(() => {
    saved.length = 0;
    let file = new Blob();
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (b: Blob) => {
          file = b;
          return 'blob:x';
        },
        revokeObjectURL: () => undefined,
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push({ name: this.download, file });
    });
  });
  const choose = async (user: Hand, item: string) => {
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(await screen.findByRole('menuitem', { name: item }));
  };

  it('saves what the filters leave', async () => {
    const { user, store } = await open('&kind=user');
    const ask = vi.spyOn(store, 'export');
    await choose(user, 'As a table (CSV)');
    expect(await screen.findByText('Saved as audit-log.csv.')).toBeInTheDocument();
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ kind: 'user', actor: '' });
    expect(ask.mock.calls[0]?.[1]).toEqual({ fromMs: T - 30 * 86_400_000, toMs: null });
    await choose(user, 'As lines of JSON');
    await screen.findByText('Saved as audit-log.jsonl.');
    expect(saved.map((s) => s.name)).toEqual(['audit-log.csv', 'audit-log.jsonl']);
    expect(await saved[1]?.file.text()).toMatch(/"end":true,"entries":3\}\n$/);
  });

  it.each([
    ['cut', /broken off, so no file was saved/],
    ['audit.export.busy', /Somebody else is exporting now/],
    ['audit.slow', /took too long/],
    [undefined, 'The audit log can’t be exported now.'],
  ])('saves nothing and says why: %s', async (reason, says) => {
    const { user, store } = await open();
    vi.spyOn(store, 'export').mockRejectedValue(failure(reason));
    await choose(user, 'As a table (CSV)');
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('can be stopped, with the focus on the button that starts it, and ends with the page', async () => {
    const { user, store, router } = await open();
    const signals: (AbortSignal | undefined)[] = [];
    vi.spyOn(store, 'export').mockImplementation((_f, _w, _format, signal?: AbortSignal) => {
      signals.push(signal);
      return new Promise<Blob>((_, no) => {
        signal?.addEventListener('abort', () => {
          no(new DOMException('x', 'AbortError'));
        });
      });
    });
    await choose(user, 'As a table (CSV)');
    expect(await screen.findByText(/^Exporting…/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop exporting' }));
    expect(signals[0]?.aborted).toBe(true);
    expect(await screen.findByText('Stopped. No file was saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export' })).toHaveFocus();
    await choose(user, 'As a table (CSV)');
    await waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    await act(() => router.navigate('/t/demo/boards'));
    expect(signals[1]?.aborted).toBe(true);
    expect(saved).toEqual([]);
  });
});
