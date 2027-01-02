/** The contact point editor (#763 §4): secrets, errors, conflicts, lost answers, tests, first use. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftOf, toBody } from '../../../alerts/contacts/draft';
import type { Failure } from '../../../alerts/contacts/week';
import { StubApi } from '../../../api/StubApi';
import {
  ApiError,
  ContactConflictError,
  type ContactPoint,
  type ContactPointTestResult,
} from '../../../api/types';
import { health, integration, point, saved, weekRow } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../../test/renderApp';
import { comeBack } from '../../../test/routingKit';

vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const BASE = '/t/demo/alerts/contact-points';
const URL_A = 'https://hooks.example.test/services/sk-canary';

type Used = Parameters<Awaited<ReturnType<StubApi['contacts']>>['reset']>[1];

async function open(path: string, points: readonly ContactPoint[], used: Used = {}) {
  const api = new StubApi();
  const contacts = await api.contacts();
  contacts.reset(points, used);
  const spies = {
    create: vi.spyOn(api, 'createContactPoint'),
    save: vi.spyOn(api, 'saveContactPoint'),
    test: vi.spyOn(api, 'testIntegration'),
    get: vi.spyOn(api, 'getContactPoint'),
  };
  const app = renderApp(`${BASE}/${path}`, { api });
  await screen.findByRole('textbox', { name: 'Name' });
  return { ...app, ...spies, api, contacts };
}

type User = Awaited<ReturnType<typeof open>>['user'];

const card = (name: RegExp | string) => screen.findByRole('group', { name });
const save = () => screen.getByRole('button', { name: 'Save' });

async function addSlack(user: User, url = URL_A): Promise<HTMLElement> {
  // With no integration yet the kinds are buttons.
  await user.click(await screen.findByRole('button', { name: /^Slack/ }));
  const c = await card(/^Slack/);
  await user.type(within(c).getByLabelText('Webhook URL'), url);
  return c;
}

const settingsOf = (call: readonly unknown[] | undefined, at: number): unknown =>
  (call?.[at] as { integrations: { settings: unknown }[] } | undefined)?.integrations[0]?.settings;

it('says when it was changed, as the list has no room for that in a narrow window', async () => {
  const updatedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  await open('payments', [point({ updatedAt })]);
  expect(screen.getByText('Updated 5 min ago')).toHaveAttribute(
    'title',
    expect.stringMatching(/\d{4}, \d\d:\d\d/),
  );
});

describe('secrets (#763 §4.3, ALR-062)', () => {
  it('keeps an untouched secret and one put back', async () => {
    const s = await open('payments', [point()]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(1);
    });
    expect(settingsOf(s.save.mock.calls[0], 2)).toEqual({ url: { keep: true } });
    await screen.findByText('v8');
    const c = await card(/^Slack/);
    expect(within(c).getByText(/Saved, ends 3f9a/)).toBeTruthy();
    await s.user.click(within(c).getByRole('button', { name: 'Replace Webhook URL' }));
    const input = within(c).getByLabelText('Webhook URL');
    expect(document.activeElement).toBe(input);
    await s.user.type(input, 'x');
    await s.user.click(within(c).getByRole('button', { name: /^Keep saved value/ }));
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), '3');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(2);
    });
    expect(settingsOf(s.save.mock.calls[1], 2)).toEqual({ url: { keep: true } });
  });

  it('sends a typed secret once and keeps it nowhere', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m),
    );
    const s = await open('payments', [point()]);
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Replace Webhook URL' }));
    const input = within(c).getByLabelText<HTMLInputElement>('Webhook URL');
    expect(input.type).toBe('password');
    await s.user.type(input, URL_A);
    await s.user.click(save());
    await screen.findByText('v8');
    expect(settingsOf(s.save.mock.calls[0], 2)).toEqual({ url: { value: URL_A } });
    const inputs = [...document.querySelectorAll('input, textarea')] as HTMLInputElement[];
    const places = [
      document.documentElement.outerHTML,
      ...inputs.map((i) => i.value),
      JSON.stringify(
        s.queryClient
          .getQueryCache()
          .getAll()
          .map((q) => [q.queryKey, q.state]),
      ),
      JSON.stringify(
        s.queryClient
          .getMutationCache()
          .getAll()
          .map((m) => m.state),
      ),
      JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
      JSON.stringify([history.state, s.router.state.location]),
      JSON.stringify(logs.map((l) => l.mock.calls.map((a) => a.map(String)))),
    ];
    for (const p of places) expect(p).not.toContain('sk-canary');
  });

  it('keeps a typed secret when the save fails', async () => {
    const s = await open('payments', [point()]);
    s.save.mockRejectedValueOnce(
      new ApiError('unavailable', 'm', {
        detail: { hint: { reason: 'secret_store_unconfigured' } },
      }),
    );
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Replace Webhook URL' }));
    await s.user.type(within(c).getByLabelText('Webhook URL'), URL_A);
    await s.user.click(save());
    expect(await screen.findByText(/has not set up an encryption key/)).toBeTruthy();
    expect(within(c).getByLabelText<HTMLInputElement>('Webhook URL').value).toBe(URL_A);
  });
});

it('an integration that is folded still says what is to know about it', async () => {
  await open('payments', [
    point({
      integrations: [
        integration('s1', 'slack', undefined, { disabled: true }),
        integration('e1', 'email'),
      ],
    }),
  ]);
  const c = await card(/^Slack/);
  expect(within(c).queryByText('Webhook URL')).toBeNull();
  expect(within(c).getByText('Enable it to send a test.')).toBeTruthy();
});

describe('error on its field (#763 §4.5)', () => {
  it('opens the card, marks the field and clears on an edit', async () => {
    const s = await open('payments', [
      point({ integrations: [integration('s1', 'slack'), integration('e1', 'email')] }),
    ]);
    s.save.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [{ pointer: '/integrations/1/settings/to/0', messageKey: 'contact.to.invalid' }],
      }),
    );
    // Several cards start collapsed.
    expect(within(await card(/^Email/)).queryByRole('textbox', { name: 'To' })).toBeNull();
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await s.user.click(save());
    const summary = await screen.findByRole('alert', { name: '1 thing to correct' });
    await waitFor(() => {
      expect(document.activeElement).toBe(summary);
    });
    const to = await within(await card(/^Email/)).findByRole('textbox', { name: 'To' });
    expect(to.getAttribute('aria-invalid')).toBe('true');
    expect(within(await card(/^Email/)).getByText(/^Enter email addresses/)).toBeTruthy();
    await s.user.click(within(summary).getByRole('button', { name: /^Email, To/ }));
    expect(document.activeElement).toBe(to);
    await s.user.type(to, ', b@example.test');
    expect(to.getAttribute('aria-invalid')).not.toBe('true');
    expect(screen.queryByRole('alert', { name: '1 thing to correct' })).toBeNull();
  });

  it('checks before it sends', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.click(await screen.findByRole('button', { name: /^Slack/ }));
    await s.user.click(save());
    expect(await screen.findByRole('alert', { name: '2 things to correct' })).toBeTruthy();
    expect(s.create).not.toHaveBeenCalled();
  });

  it('names who has a role', async () => {
    const s = await open('payments', [
      point(),
      point({ uid: 'ops', name: 'Ops', isDefault: true }),
    ]);
    const box = await screen.findByRole('checkbox', { name: /^Default/ });
    expect((box as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Ops' })).toBeTruthy();
    s.save.mockRejectedValueOnce(
      new ApiError('conflict', 'm', { detail: { hint: { reason: 'fallback_taken' } } }),
    );
    await s.user.click(screen.getByRole('checkbox', { name: /^Fallback/ }));
    await s.user.click(save());
    const alert = await screen.findByRole('alert', { name: '1 thing to correct' });
    expect(within(alert).getByText(/already has this role/)).toBeTruthy();
  });
});

describe('conflict (#763 §4.4)', () => {
  const theirs = point({
    version: 8,
    etag: '8',
    name: 'Theirs',
    templates: { title: 'theirs' },
    integrations: [
      integration('s1', 'slack', { url: saved('9999', '2026-12-09T10:00:00Z') }),
      integration('e1', 'email'),
    ],
  });

  async function clash() {
    const s = await open('payments', [point()]);
    s.save.mockRejectedValueOnce(new ContactConflictError(theirs));
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' mine');
    s.contacts.reset([theirs]);
    await s.user.click(save());
    const dialog = await screen.findByRole('dialog', { name: /Someone else saved/ });
    return { ...s, dialog };
  }

  it('lists what changed and loads theirs', async () => {
    const { user, dialog } = await clash();
    for (const text of [/Theirs/, /Message templates/, /Added: Email/, /A secret of Slack/]) {
      expect(within(dialog).getByText(text)).toBeTruthy();
    }
    expect(within(dialog).getByText(/Saving yours removes: Email/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Load theirs' }));
    expect(await screen.findByText('v8')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Theirs');
  });

  it('saves mine over their version, with their templates', async () => {
    const { user, dialog, save: spy } = await clash();
    await user.click(within(dialog).getByRole('button', { name: 'Save mine as v9' }));
    await screen.findByText('v9');
    expect(spy.mock.calls[1]?.[1]).toBe('8');
    expect(spy.mock.calls[1]?.[2]).toMatchObject({
      name: 'Payments mine',
      templates: { title: 'theirs' },
    });
  });
});

describe('lost create (#763 §4.4)', () => {
  it('finds the point it created', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    s.create.mockImplementationOnce(async (body) => {
      s.contacts.create(body);
      await Promise.resolve();
      throw new ApiError('network', 'm');
    });
    await s.user.click(save());
    const uid = (s.create.mock.calls[0]?.[0] as { uid: string }).uid;
    expect(uid).toMatch(/^[0-9a-z]{12}$/);
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(`${BASE}/${uid}`);
    });
  });

  it('says it was not saved, then that it was, under one uid', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    const late: Parameters<StubApi['createContactPoint']>[0][] = [];
    s.create.mockImplementationOnce((body) => {
      late.push(body);
      return Promise.reject(new ApiError('network', 'm'));
    });
    await s.user.click(save());
    expect(await screen.findByText('Not saved. Try again.')).toBeTruthy();
    // The first request lands after all.
    for (const body of late) s.contacts.create(body);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
    await s.user.click(save());
    expect(await screen.findByText(/Your first save went through/)).toBeTruthy();
    const uids = s.create.mock.calls.map((c) => (c[0] as { uid: string }).uid);
    expect(new Set(uids).size).toBe(1);
    expect(s.create).toHaveBeenCalledTimes(2);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Mine 2');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save.mock.calls[0]?.slice(0, 2)).toEqual([uids[0], '1']);
    });
  });
});

describe('lost create that someone has changed since (#764 part B review r2)', () => {
  type Kit = Awaited<ReturnType<typeof open>>;
  const uidOf = (s: Kit) => (s.create.mock.calls[0]?.[0] as { uid: string }).uid;
  /** The create lands, a colleague saves it as v2, and only then is it found. */
  async function lose(
    found: 'at once' | 'on the next save',
  ): Promise<Kit & { dialog: HTMLElement }> {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    s.create.mockImplementationOnce((body) => {
      const p = s.contacts.create(body);
      s.contacts.save(p.uid, p.etag, toBody({ ...draftOf(p), name: 'Theirs' }));
      return Promise.reject(new ApiError('network', 'm'));
    });
    if (found === 'on the next save') s.get.mockRejectedValueOnce(new ApiError('network', 'm'));
    await s.user.click(save());
    if (found === 'on the next save') {
      expect(await screen.findByText(/The answer was lost/)).toBeTruthy();
      await s.user.click(save());
    }
    return { ...s, dialog: await screen.findByRole('dialog', { name: /Someone else saved/ }) };
  }
  const stored = (s: Kit) => s.contacts.get(uidOf(s));

  it.each(['at once', 'on the next save'] as const)(
    'found %s: a conflict, and theirs stays until the user decides',
    async (found) => {
      const s = await lose(found);
      expect(
        within(s.dialog).getByText(/Your first save went through.*changed it since.*v2/),
      ).toBeTruthy();
      expect(within(s.dialog).queryByText(/Nothing you can see|Since you opened it/)).toBeNull();
      expect(stored(s)).toMatchObject({ name: 'Theirs', version: 2 });
      expect(s.save).not.toHaveBeenCalled();
      await s.user.click(within(s.dialog).getByRole('button', { name: 'Save mine as v3' }));
      await waitFor(() => {
        expect(locationOf(s.router)).toContain(`${BASE}/${uidOf(s)}`);
      });
      expect(s.save.mock.calls[0]?.slice(0, 2)).toEqual([uidOf(s), '2']);
      expect(stored(s)).toMatchObject({ name: 'Mine', version: 3 });
    },
  );

  it('Keep editing, then Save: asks again', async () => {
    const s = await lose('at once');
    await s.user.click(within(s.dialog).getByRole('button', { name: 'Keep editing' }));
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
    await s.user.click(save());
    expect(await screen.findByRole('dialog', { name: /Someone else saved/ })).toBeTruthy();
    expect(screen.queryByText(/Save again to keep your changes/)).toBeNull();
    expect(stored(s)).toMatchObject({ name: 'Theirs', version: 2 });
  });

  it('Load theirs goes to its own page', async () => {
    const s = await lose('at once');
    await s.user.click(within(s.dialog).getByRole('button', { name: 'Load theirs' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(`${BASE}/${uidOf(s)}`);
    });
    expect(await screen.findByText('v2')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Theirs');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(document.body.textContent).not.toContain('Saved as v2');
  });

  it('as it was created, it is still taken as saved', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    s.create.mockImplementationOnce((body) => {
      s.contacts.create(body);
      return Promise.reject(new ApiError('network', 'm'));
    });
    await s.user.click(save());
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(`${BASE}/${uidOf(s)}`);
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored(s).version).toBe(1);
  });
});

describe('lost create, rarer (#798)', () => {
  const lost = () => new ApiError('network', 'm');
  /** A create that lands, its answer lost, and the lookup after it lost too. */
  async function loseBoth() {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    s.create.mockImplementationOnce((body) => {
      s.contacts.create(body);
      return Promise.reject(lost());
    });
    s.get.mockRejectedValueOnce(lost());
    await s.user.click(save());
    await screen.findByText(/The answer was lost/);
    const uid = (s.create.mock.calls[0]?.[0] as { uid: string }).uid;
    const again = async () => {
      await s.user.click(save());
      await waitFor(() => {
        expect(save()).not.toBeDisabled();
      });
    };
    return { ...s, uid, again, home: `${BASE}/${uid}` };
  }
  const mine = (s: Awaited<ReturnType<typeof loseBoth>>) =>
    s.contacts.list().items.filter((p) => p.name.startsWith('Mine'));

  it.each(['network', 'internal', 'forbidden'] as const)(
    'uid taken and the lookup fails too (%s): still one contact point',
    async (kind) => {
      const s = await loseBoth();
      s.get.mockRejectedValueOnce(new ApiError(kind, 'm'));
      await s.again();
      expect(screen.getByText(/The answer was lost/)).toBeTruthy();
      await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
      await s.again();
      expect(await screen.findByText(/Your first save went through/)).toBeTruthy();
      expect(new Set(s.create.mock.calls.map((c) => c[0].uid))).toEqual(new Set([s.uid]));
      await s.user.click(save());
      await waitFor(() => {
        expect(locationOf(s.router)).toContain(s.home);
      });
      expect(mine(s)).toMatchObject([{ uid: s.uid, name: 'Mine 2', version: 2 }]);
    },
  );

  it.each(['unknown', 'unavailable', 'internal'] as const)(
    'a create that landed but was answered as failed (%s): what was typed since is kept',
    async (kind) => {
      const s = await open('new', [point({ isDefault: true })]);
      await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
      await addSlack(s.user);
      s.create.mockImplementationOnce((body) => {
        s.contacts.create(body);
        return Promise.reject(new ApiError(kind, 'm'));
      });
      await s.user.click(save());
      await waitFor(() => {
        expect(save()).not.toBeDisabled();
      });
      await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
      s.create.mockRejectedValueOnce(lost());
      await s.user.click(save());
      expect(await screen.findByText(/Your first save went through/)).toBeTruthy();
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Mine 2');
    },
  );

  it('uid taken by a deleted one: a new uid', async () => {
    const s = await loseBoth();
    s.contacts.remove(s.uid, '1');
    await s.again();
    expect(screen.getByText('Not saved. Try again.')).toBeTruthy();
    await s.user.click(save());
    await waitFor(() => {
      expect(locationOf(s.router)).not.toContain(`${BASE}/new`);
    });
    expect(mine(s)).toHaveLength(1);
    expect(mine(s)[0]?.uid).not.toBe(s.uid);
  });

  it('Load theirs after "Your first save went through" goes to its own page', async () => {
    const s = await loseBoth();
    await s.again();
    expect(await screen.findByText(/Your first save went through/)).toBeTruthy();
    const p = s.contacts.get(s.uid);
    s.contacts.save(p.uid, p.etag, toBody({ ...draftOf(p), name: 'Theirs' }));
    await s.user.click(save());
    const dialog = await screen.findByRole('dialog', { name: /Someone else saved/ });
    await s.user.click(within(dialog).getByRole('button', { name: 'Load theirs' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(s.home);
    });
    expect(await screen.findByText('v2')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value).toBe('Theirs');
    expect(s.contacts.get(s.uid)).toMatchObject({ name: 'Theirs', version: 2 });
  });
});

describe('save and send test (#763 §4.6, ALR-061)', () => {
  it('creates, then sends one test, and none on a remount', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    const c = await addSlack(s.user);
    await s.user.click(within(c).getByRole('button', { name: 'Save and send test' }));
    expect(await screen.findByText(/^Sent\. Slack answered 200/)).toBeTruthy();
    expect(s.test).toHaveBeenCalledTimes(1);
    // What a reload would render: the same location with its state.
    const { pathname, search } = s.router.state.location;
    const state: unknown = s.router.state.location.state;
    expect(JSON.stringify(state)).not.toContain('test');
    cleanup();
    renderApp(`${pathname}${search}`, { api: s.api });
    await screen.findByRole('textbox', { name: 'Name' });
    expect(s.test).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the save is refused', async () => {
    const s = await open('payments', [point()]);
    s.save.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [{ pointer: '/name', messageKey: 'contact.name.invalid' }],
      }),
    );
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'x');
    await s.user.click(
      within(await card(/^Slack/)).getByRole('button', { name: 'Save and send test' }),
    );
    await screen.findByRole('alert', { name: '1 thing to correct' });
    expect(s.test).not.toHaveBeenCalled();
  });

  it('says why a disabled integration cannot be tested', async () => {
    await open('payments', [
      point({ integrations: [integration('s1', 'slack', undefined, { disabled: true })] }),
    ]);
    const c = await card(/^Slack/);
    const b = within(c).getByRole<HTMLButtonElement>('button', { name: 'Send test' });
    expect(b.disabled).toBe(true);
    expect(within(c).getByText('Enable it to send a test.')).toBeTruthy();
    expect(screen.getByText(/reach nobody/)).toBeTruthy();
  });

  it('edited while testing: says what was tested, and by whom it was saved', async () => {
    const s = await open('payments', [point()]);
    let answer: (r: ContactPointTestResult) => void = () => undefined;
    s.test.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await s.user.click(within(c).getByRole('button', { name: 'Replace Webhook URL' }));
    await s.user.type(within(c).getByLabelText('Webhook URL'), URL_A);
    s.contacts.reset([point({ version: 9, etag: '9' })]);
    act(() => {
      answer({
        outcome: 'success',
        integration: 's1',
        kind: 'slack',
        job: 'j',
        status: 200,
        latencyMs: 5,
      });
    });
    expect(await within(c).findByText(/^Sent\. Slack answered 200/)).toBeTruthy();
    expect(within(c).getByText(/saved settings \(v7\), not your changes/)).toBeTruthy();
    expect(await within(c).findByText(/Someone saved v9/)).toBeTruthy();
    // The draft is untouched by the re-read; one's own save clears the result.
    expect(within(c).getByLabelText<HTMLInputElement>('Webhook URL').value).toBe(URL_A);
    s.contacts.reset([point()]);
    await s.user.click(save());
    await screen.findByText('v8');
    expect(screen.queryByText(/^Sent\. Slack answered 200/)).toBeNull();
    expect(screen.queryByText(/Someone saved/)).toBeNull();
  });
});

describe('review r1 (#763)', () => {
  const nameBox = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' });
  const invalid = (pointer: string, messageKey: string) =>
    new ApiError('invalid', 'm', { fields: [{ pointer, messageKey }] });

  /** A test answered while version 9 was stored by someone else: the note with Reload. */
  async function someoneSaved(edit: string) {
    const s = await open('payments', [point()]);
    s.get.mockResolvedValueOnce(point({ version: 9, etag: '9', name: 'Theirs' }));
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await within(c).findByText(/Someone saved v9/);
    s.contacts.reset([point({ version: 9, etag: '9', name: 'Theirs' })]);
    if (edit !== '') await s.user.type(nameBox(), edit);
    return { ...s, reload: within(c).getByRole('button', { name: 'Reload' }) };
  }

  it('1: Reload takes the stored version when nothing was changed', async () => {
    const s = await someoneSaved('');
    await s.user.click(s.reload);
    await screen.findByText('v9');
    expect(nameBox().value).toBe('Theirs');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('1: Reload with unsaved changes offers both versions, and drops neither', async () => {
    const s = await someoneSaved(' mine');
    await s.user.click(s.reload);
    const dialog = await screen.findByRole('dialog', { name: /Someone else saved/ });
    expect(within(dialog).getByRole('button', { name: 'Load theirs' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Save mine as v10' })).toBeTruthy();
    await s.user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(nameBox().value).toBe('Payments mine');
  });

  it('1: a reload that answers after a save started is ignored', async () => {
    const s = await someoneSaved(' mine');
    let answer: (p: ContactPoint) => void = () => undefined;
    s.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await s.user.click(s.reload);
    s.contacts.reset([point()]);
    await s.user.click(save());
    await screen.findByText('v8');
    act(() => {
      answer(point({ version: 9, etag: '9', name: 'Theirs' }));
    });
    await act(() => Promise.resolve());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(nameBox().value).toBe('Payments mine');
  });

  it('2: OAuth2 on a saved webhook asks for its URL again, on the field', async () => {
    const s = await open('payments', [
      point({ integrations: [integration('w1', 'webhook', { url: saved('beef') })] }),
    ]);
    s.save.mockRejectedValueOnce(
      invalid('/integrations/0/settings/url', 'contact.url.https_required'),
    );
    await s.user.type(nameBox(), '!');
    await s.user.click(save());
    const c = await card(/^Webhook/);
    const url = await within(c).findByLabelText('URL');
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(within(c).getByText(/^Enter the URL again: OAuth2 needs one/)).toBeTruthy();
    expect(within(c).getByRole('button', { name: 'Keep saved value of URL' })).toBeTruthy();
  });

  it('2: any other error of a saved secret or certificate shows in its field', async () => {
    const tls = { clientCert: saved(), clientKey: saved() };
    const s = await open('payments', [
      point({ integrations: [integration('w1', 'webhook', { url: saved('beef'), tls })] }),
    ]);
    s.save.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [
          { pointer: '/integrations/0/settings/url', messageKey: 'contact.url.invalid' },
          {
            pointer: '/integrations/0/settings/tls/clientKey',
            messageKey: 'contact.tls.clientKey.mismatch',
          },
        ],
      }),
    );
    await s.user.type(nameBox(), '!');
    await s.user.click(save());
    const summary = await screen.findByRole('alert', { name: '2 things to correct' });
    const c = await card(/^Webhook/);
    expect(within(c).getByText(/^Saved, ends beef/)).toBeTruthy();
    expect(within(c).getByText(/^Enter a full URL/)).toBeTruthy();
    expect(within(c).getByText('This key does not belong to the certificate.')).toBeTruthy();
    await s.user.click(within(summary).getByRole('button', { name: /^Webhook, URL/ }));
    expect(document.activeElement).toBe(within(c).getByRole('button', { name: 'Replace URL' }));
    await s.user.click(within(summary).getByRole('button', { name: /^Webhook, Private key/ }));
    expect(document.activeElement).toBe(
      within(c).getByRole('button', { name: 'Replace Client certificate' }),
    );
  });

  it('3: a saved header secret is not erased by unticking Secret', async () => {
    const headers = [{ name: 'X-Key', secretValue: saved() }];
    const s = await open('payments', [
      point({ integrations: [integration('w1', 'webhook', { url: saved(), headers })] }),
    ]);
    const c = await card(/^Webhook/);
    await s.user.click(within(c).getByRole('checkbox', { name: 'Secret' }));
    await s.user.click(save());
    await screen.findByRole('alert', { name: '1 thing to correct' });
    expect(s.save).not.toHaveBeenCalled();
    const value = within(c).getByLabelText('Header 1 value');
    expect(value.getAttribute('aria-invalid')).toBe('true');
    expect(within(c).getByText(/would erase the saved secret/)).toBeTruthy();
    await s.user.type(value, 'plain');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(1);
    });
    expect(settingsOf(s.save.mock.calls[0], 2)).toMatchObject({
      headers: [{ name: 'X-Key', value: 'plain' }],
    });
  });

  it('4: the form is free while the test of a save runs, and its answer is never inert', async () => {
    const s = await open('payments', [point()]);
    let answer: (r: ContactPointTestResult) => void = () => undefined;
    s.test.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await s.user.type(nameBox(), '!');
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Save and send test' }));
    await within(c).findByText('Sending…');
    await waitFor(() => {
      expect(document.querySelector('[data-contact-editor] [inert]')).toBeNull();
    });
    expect((save() as HTMLButtonElement).disabled).toBe(false);
    await s.user.type(nameBox(), '?');
    expect(nameBox().value).toBe('Payments!?');
    // Another save under way: its form is inert, the answer's region is not.
    s.save.mockImplementationOnce(() => new Promise(() => undefined));
    await s.user.click(save());
    await waitFor(() => {
      expect(document.querySelector('[data-contact-editor] [inert]')).not.toBeNull();
    });
    act(() => {
      answer({ outcome: 'pending', integration: 's1', kind: 'slack', job: 'j' });
    });
    const said = await within(c).findByText(/^No answer within/);
    expect(said.closest('[role="status"]')).not.toBeNull();
    expect(said.closest('[inert]')).toBeNull();
  });

  it('the region that a test is said in is there before it, folded or not (look C, finding 4)', async () => {
    const s = await open('payments', [point()]);
    s.test.mockImplementationOnce(() => new Promise(() => undefined));
    const c = await card(/^Slack/);
    const region = within(c).getByRole('status');
    expect(region.textContent).toBe('');
    await s.user.click(within(c).getByRole('button', { name: 'Slack' }));
    expect(within(c).getByRole('status')).toBe(region);
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await waitFor(() => {
      expect(region.textContent).toBe('Sending…');
    });
  });

  it('4: a save that stays on the page puts the focus back', async () => {
    const s = await open('payments', [point()]);
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Replace Webhook URL' }));
    await s.user.type(within(c).getByLabelText('Webhook URL'), URL_A);
    await s.user.keyboard('{Control>}s{/Control}');
    await screen.findByText('v8');
    // The typed field is gone: the focus goes to what took its place.
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(c).getByRole('button', { name: 'Replace Webhook URL' }),
      );
    });
  });

  it('5: opening it again reads it again', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(nameBox(), 'Mine');
    await addSlack(s.user);
    await s.user.click(save());
    await screen.findByText('v1');
    const uid = (s.create.mock.calls[0]?.[0] as { uid: string }).uid;
    await s.user.click(screen.getAllByRole('link', { name: 'Contact points' })[0] as HTMLElement);
    await screen.findByRole('table', { name: 'Contact points' });
    s.contacts.reset([point({ uid, name: 'Changed since', version: 3, etag: '3' })]);
    await s.user.click(screen.getByRole('link', { name: 'Mine' }));
    expect(await screen.findByText('v3')).toBeTruthy();
    expect(nameBox().value).toBe('Changed since');
  });

  it('6: says that a point without an integration reaches nobody', async () => {
    await open('payments', [point({ integrations: [] })]);
    expect(await screen.findByText(/^Alerts sent here reach nobody/)).toBeTruthy();
    cleanup();
    const s = await open('new', []);
    expect(screen.queryByText(/^Alerts sent here reach nobody/)).toBeNull();
    await s.user.type(nameBox(), 'A');
    expect(await screen.findByText(/^Alerts sent here reach nobody/)).toBeTruthy();
  });

  it('7: says when the policy sends nothing to the default', async () => {
    await open('payments', [point({ isDefault: true })], { payments: { routes: [] } });
    const text = await screen.findByText(/^No alerts are sent here yet/);
    expect(text.textContent).toMatch(/notification policy/);
    expect(text.textContent).not.toMatch(/make it the default/);
  });

  it('10: an error entry opens Advanced again', async () => {
    const s = await open('payments', [
      point({ integrations: [integration('w1', 'webhook', { url: saved() })] }),
    ]);
    s.save.mockRejectedValueOnce(
      invalid('/integrations/0/settings/maxAlerts', 'contact.maxAlerts.invalid'),
    );
    await s.user.type(nameBox(), '!');
    await s.user.click(save());
    const summary = await screen.findByRole('alert', { name: '1 thing to correct' });
    const c = await card(/^Webhook/);
    await s.user.click(within(c).getByRole('button', { name: 'Advanced' }));
    expect(within(c).queryByLabelText('Most alerts in one request')).toBeNull();
    await s.user.click(within(summary).getByRole('button', { name: /^Webhook, Most alerts/ }));
    expect(document.activeElement).toBe(within(c).getByLabelText('Most alerts in one request'));
  });

  it('11: links the error of a checkbox to it', async () => {
    const s = await open('payments', [point({ integrations: [integration('e1', 'email')] })]);
    const described = (box: HTMLElement): string =>
      (box.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
    s.save.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [
          { pointer: '/isHeartbeat', messageKey: 'contact.isHeartbeat.fallback' },
          { pointer: '/delivery/rateLimit', messageKey: 'contact.delivery.rateLimit.invalid' },
          { pointer: '/integrations/0/settings/digest', messageKey: 'contact.digest.invalid' },
        ],
      }),
    );
    await s.user.type(nameBox(), '!');
    await s.user.click(save());
    await screen.findByRole('alert', { name: '3 things to correct' });
    for (const [name, text] of [
      [/^Heartbeat/, /both the fallback and the heartbeat/],
      [/^Limit how often/, /Give both/],
      [/^Collect low severities/, /Give the severities/],
    ] as const) {
      const box = screen.getByRole('checkbox', { name });
      expect(box.getAttribute('aria-invalid')).toBe('true');
      expect(described(box)).toMatch(text);
    }
  });
});

const SOURCE = 'https://api.incident.io/v2/alert_events/http/01J8Z3K4M5';

const PAGE_GROUPED = 'One alert per alert group: another problem that joins it may not page again.';
const pageTest = (name: string): string =>
  `A test is real and can page whoever is on call. It is marked TEST: resolve it in ${name} after.`;

/** The kinds that keep something open: what the editor says and refuses is the same, with their name. */
const PAGING = [
  {
    kind: 'pagerduty',
    name: 'PagerDuty',
    title: /^PagerDuty/,
    grouped: PAGE_GROUPED,
    test: pageTest('PagerDuty'),
    fill: async (user: User, c: HTMLElement) => {
      await user.type(within(c).getByLabelText('Integration key'), 'R'.repeat(32));
    },
  },
  {
    kind: 'incidentio',
    name: 'incident.io',
    title: /^incident\.io/,
    grouped: PAGE_GROUPED,
    test: pageTest('incident.io'),
    fill: async (user: User, c: HTMLElement) => {
      await user.type(within(c).getByLabelText('Alert source URL'), SOURCE);
      await user.type(within(c).getByLabelText('Token'), 'tok_1');
    },
  },
  {
    kind: 'jira',
    name: 'Jira',
    title: /^Jira/,
    grouped: 'One ticket per alert group: another problem that joins it becomes a comment.',
    test: 'A test makes a real ticket marked TEST and moves it to the resolved status. Its watchers may be notified.',
    fill: async (user: User, c: HTMLElement) => {
      await user.type(within(c).getByLabelText('Site URL'), 'https://your-site.example.test');
      await user.type(within(c).getByLabelText('Account email'), 'a@example.test');
      await user.type(within(c).getByLabelText('API token'), 'tok_1');
      await user.type(within(c).getByLabelText('Project key'), 'OPS');
    },
  },
];

const described = (el: HTMLElement): string =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
const box = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name });
const addKind = async (user: User, name: RegExp) => {
  await user.click(screen.getByRole('button', { name: 'Add integration' }));
  await user.click(await screen.findByRole('menuitem', { name }));
};

describe.each(PAGING)(
  '$name (#763, #754, #756, #757)',
  ({ kind, name, title, fill, grouped, test }) => {
    const saved1 = () => point({ integrations: [integration('p1', kind)] });
    const left = `If something is still open in ${name}, resolve it there: it stays open.`;
    const noBeat = `A heartbeat can’t go to ${name}: it would stay open.`;

    it('locks send resolved on and the heartbeat off, and says why', async () => {
      const delivery = { retries: 5, timeoutSeconds: 10, sendResolved: false };
      const s = await open('payments', [point({ delivery })]);
      expect(box(/alert resolves/).checked).toBe(false);
      expect(box(/^Heartbeat/).disabled).toBe(false);
      await addKind(s.user, title);
      expect(box(/alert resolves/).checked).toBe(true);
      expect(box(/alert resolves/).disabled).toBe(true);
      expect(described(box(/alert resolves/))).toBe(
        `Always on for ${name}: what it opened closes only when the alert resolves.`,
      );
      expect(box(/^Heartbeat/).disabled).toBe(true);
      expect(described(box(/^Heartbeat/))).toBe(noBeat);
      // Gone again: the user's own choice is back.
      await s.user.click(screen.getByRole('button', { name: `Remove ${name}` }));
      expect(box(/alert resolves/).checked).toBe(false);
      expect(box(/alert resolves/).disabled).toBe(false);
    });

    it('lets a heartbeat point drop the role, not save with both', async () => {
      const s = await open('payments', [point({ isHeartbeat: true })]);
      await addKind(s.user, title);
      await fill(s.user, await card(title));
      expect(described(box(/^Heartbeat/))).toBe(noBeat);
      await s.user.click(save());
      expect(await screen.findByRole('alert', { name: '1 thing to correct' })).toBeTruthy();
      expect(s.save).not.toHaveBeenCalled();
      await s.user.click(box(/^Heartbeat/));
      await s.user.click(save());
      await waitFor(() => {
        expect(s.save).toHaveBeenCalledTimes(1);
      });
    });

    it('drops the heartbeat error with the integration', async () => {
      const s = await open('payments', [point({ isHeartbeat: true })]);
      await addKind(s.user, title);
      await fill(s.user, await card(title));
      await s.user.click(save());
      expect(await screen.findByRole('alert', { name: '1 thing to correct' })).toBeTruthy();
      await s.user.click(screen.getByRole('button', { name: `Remove ${name}` }));
      expect(screen.queryByRole('alert', { name: /to correct/ })).toBeNull();
      expect(screen.queryByText(noBeat)).toBeNull();
    });

    it('says on its open card that a group is one alert, before it is saved too', async () => {
      const s = await open('payments', [point()]);
      expect(screen.queryByText(grouped)).toBeNull();
      await addKind(s.user, title);
      const c = await card(title);
      expect(within(c).getByText(grouped)).toBeTruthy();
      await s.user.click(within(c).getByRole('button', { name: title, expanded: true }));
      expect(within(c).queryByText(grouped)).toBeNull();
      cleanup();
      await open('payments', [saved1()]);
      expect(within(await card(title)).getByText(grouped)).toBeTruthy();
    });

    it('says before a test that it is real', async () => {
      await open('payments', [
        point({ integrations: [integration('p1', kind), integration('s1', 'slack')] }),
      ]);
      const button = async (c: RegExp) =>
        within(await card(c)).getByRole('button', { name: 'Send test' });
      expect(described(await button(title))).toContain(test);
      expect(described(await button(/^Slack/))).not.toMatch(/TEST/);
    });

    it('says that what is open stays when the integration is disabled', async () => {
      const s = await open('payments', [saved1()]);
      const c = await card(title);
      expect(within(c).queryByText(left)).toBeNull();
      await s.user.click(within(c).getByRole('checkbox', { name: 'Enabled' }));
      expect(within(c).getByText(left)).toBeTruthy();
      await s.user.click(within(c).getByRole('checkbox', { name: 'Enabled' }));
      expect(within(c).queryByText(left)).toBeNull();
    });

    it('says so when a saved one is removed, not a new one', async () => {
      const s = await open('payments', [
        point({ integrations: [integration('p1', kind), integration('s1', 'slack')] }),
      ]);
      await s.user.click(screen.getByRole('button', { name: 'Remove Slack' }));
      expect(screen.queryByText(left)).toBeNull();
      await s.user.click(screen.getByRole('button', { name: `Remove ${name}` }));
      expect(screen.getByText(left)).toBeTruthy();
      cleanup();
      const n = await open('payments', [point()]);
      await addKind(n.user, title);
      await n.user.click(screen.getByRole('button', { name: `Remove ${name}` }));
      expect(screen.queryByText(left)).toBeNull();
    });

    it('says what the limit does to it', async () => {
      const s = await open('payments', [point()]);
      await s.user.click(box(/^Limit how often/));
      const plain = 'Above the limit, alerts wait and come as one digest. None is lost.';
      expect(screen.getByText(plain)).toBeTruthy();
      await addKind(s.user, title);
      expect(screen.queryByText(plain)).toBeNull();
      expect(
        screen.getByText(
          `Above the limit, alerts wait. Then the latest message of each group goes to ${name}; any other integration gets one digest.`,
        ),
      ).toBeTruthy();
    });
  },
);

describe('several paging kinds, and what is theirs alone (#756)', () => {
  const moved = (name: string) =>
    `If something is still open in ${name}, resolve it there. Alerts still firing reach the new place at their next repeat.`;

  it('names both, in the order of the kinds', async () => {
    const s = await open('payments', [
      point({ integrations: [integration('i1', 'incidentio'), integration('p1', 'pagerduty')] }),
    ]);
    const both = 'PagerDuty and incident.io';
    expect(described(box(/alert resolves/))).toContain(`Always on for ${both}:`);
    expect(described(box(/^Heartbeat/))).toContain(`can’t go to ${both}:`);
    await s.user.click(screen.getByRole('button', { name: 'Remove PagerDuty' }));
    expect(
      screen.getByText(/^If something is still open in PagerDuty, .*stays open\.$/),
    ).toBeTruthy();
    await s.user.click(screen.getByRole('button', { name: 'Remove incident.io' }));
    expect(screen.getByText(new RegExp(`still open in ${both},`))).toBeTruthy();
  });

  it('says what happens in PagerDuty when the key or the region changes', async () => {
    const s = await open('payments', [point({ integrations: [integration('p1', 'pagerduty')] })]);
    const c = await card(/^PagerDuty/);
    const note = () => within(c).queryAllByText(moved('PagerDuty')).length;
    expect(note()).toBe(0);
    await s.user.click(within(c).getByRole('button', { name: 'Replace Integration key' }));
    expect(note()).toBe(1);
    await s.user.click(within(c).getByRole('button', { name: /^Keep saved value/ }));
    expect(note()).toBe(0);
    await s.user.click(within(c).getByRole('button', { name: /Region$/ }));
    await s.user.click(await screen.findByRole('option', { name: 'US' }));
    expect(note()).toBe(1);
  });

  it('says both what a changed source leaves behind and that its token is asked for', async () => {
    const s = await open('payments', [point({ integrations: [integration('i1', 'incidentio')] })]);
    const c = await card(/^incident\.io/);
    const url = within(c).getByLabelText<HTMLInputElement>('Alert source URL');
    expect(url.value).toMatch(/^https:\/\/api\.incident\.io/);
    expect(described(url)).not.toMatch(/still open/);
    await s.user.type(url, '9');
    expect(described(url)).toContain(moved('incident.io'));
    expect(described(url)).toContain('Changing this may ask for the token again');
    s.save.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [
          {
            pointer: '/integrations/0/settings/token',
            messageKey: 'contact.secret.rebind_required',
          },
        ],
      }),
    );
    await s.user.click(save());
    expect(
      await within(c).findByText(
        'Enter it again: the saved one was set for a different server, account, token URL or source.',
      ),
    ).toBeTruthy();
  });

  it('asks for the email of a Jira Cloud account only, and writes the extra fields (#757)', async () => {
    const s = await open('payments', [point({ integrations: [integration('j1', 'jira')] })]);
    const c = await card(/^Jira/);
    expect(within(c).getByLabelText<HTMLInputElement>('Account email').value).toBe(
      'alerts@example.test',
    );
    await s.user.click(within(c).getByRole('button', { name: 'Advanced' }));
    expect(
      within(c).getByText(/^Needed when Jira requires more\. A choice is \{"value"/),
    ).toBeTruthy();
    await s.user.click(within(c).getByRole('button', { name: 'Add field' }));
    await s.user.type(within(c).getByLabelText('Field 3 ID'), 'components');
    await s.user.type(within(c).getByLabelText('Field 3 value'), 'x');
    await s.user.click(within(c).getByRole('button', { name: /Hosted$/ }));
    await s.user.click(await screen.findByRole('option', { name: 'Data Center' }));
    expect(within(c).queryByLabelText('Account email')).toBeNull();
    expect(within(c).getByText(/^Changing this may ask for the API token again/)).toBeTruthy();
    await s.user.click(within(c).getByRole('button', { name: 'Replace API token' }));
    await s.user.type(within(c).getByLabelText('API token'), 'tok_2');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(1);
    });
    const sent = settingsOf(s.save.mock.calls[0], 2);
    expect(sent).toMatchObject({
      deployment: 'datacenter',
      token: { value: 'tok_2' },
      extraFields: [
        { key: 'customfield_10042', value: '{"value": "Platform"}' },
        { key: 'duedate', value: '2027-01-31' },
        { key: 'components', value: 'x' },
      ],
    });
    expect(sent).not.toHaveProperty('email');
  });

  it('opens Advanced when a test names a field that belongs there (#757 review r1 #10)', async () => {
    const s = await open('payments', [point({ integrations: [integration('j1', 'jira')] })]);
    const c = await card(/^Jira/);
    const refuses = (field: string): void => {
      s.test.mockResolvedValueOnce({
        outcome: 'failed',
        integration: 'j1',
        kind: 'jira',
        job: 'j',
        class: 'http_status',
        status: 400,
        reason: 'ticket_field',
        field,
      });
    };
    refuses('issuetype');
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await within(c).findByText(/the field issuetype is missing/);
    expect(within(c).queryByText('Extra fields')).toBeNull();
    refuses('customfield_10099');
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await within(c).findByText(/customfield_10099 .* under Advanced, Extra fields\.$/);
    expect(within(c).getByText('Extra fields')).toBeTruthy();
    expect(within(c).getByRole('button', { name: 'Add field' })).toBeTruthy();
  });

  it('edits custom details without a secret box', async () => {
    const s = await open('payments', [point({ integrations: [integration('p1', 'pagerduty')] })]);
    const c = await card(/^PagerDuty/);
    await s.user.click(within(c).getByRole('button', { name: 'Advanced' }));
    expect(within(c).queryByRole('checkbox', { name: 'Secret' })).toBeNull();
    await s.user.click(within(c).getByRole('button', { name: 'Add detail' }));
    await s.user.type(within(c).getByLabelText('Detail 3 name'), 'labels');
    await s.user.click(save());
    await screen.findByRole('alert', { name: '1 thing to correct' });
    expect(within(c).getByLabelText('Detail 3 name').getAttribute('aria-invalid')).toBe('true');
    await s.user.clear(within(c).getByLabelText('Detail 3 name'));
    await s.user.type(within(c).getByLabelText('Detail 3 name'), 'runbook');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(1);
    });
    expect(settingsOf(s.save.mock.calls[0], 2)).toMatchObject({
      routingKey: { keep: true },
      customDetails: [
        { key: 'team', value: 'sre' },
        { key: 'note', value: '' },
        { key: 'runbook', value: '' },
      ],
    });
  });
});

describe('review r2 (#763)', () => {
  const nameBox = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' });

  it('2: a refused test leaves the focus with someone who is typing', async () => {
    const s = await open('payments', [point()]);
    let refuse: (e: Error) => void = () => undefined;
    s.test.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = reject;
        }),
    );
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await s.user.type(nameBox(), 'a');
    const fields = [
      { pointer: '/integrations/0/settings/url', messageKey: 'contact.secret.rebind_required' },
    ];
    act(() => {
      refuse(new ApiError('invalid', 'm', { fields }));
    });
    expect(await screen.findByRole('alert', { name: '1 thing to correct' })).toBeTruthy();
    expect(document.activeElement).toBe(nameBox());
    await s.user.keyboard('b');
    expect(nameBox().value).toBe('Paymentsab');
  });

  it.each([
    ['Save mine as v10', '!', 'v10'],
    ['Load theirs', '!', 'v9'],
    ['', '', 'v9'],
  ])('3: the focus after Reload is on the test button: %s', async (button, edit, version) => {
    const s = await open('payments', [point()]);
    s.get.mockResolvedValueOnce(point({ version: 9, etag: '9' }));
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: 'Send test' }));
    await within(c).findByText(/Someone saved v9/);
    s.contacts.reset([point({ version: 9, etag: '9' })]);
    if (edit !== '') await s.user.type(nameBox(), edit);
    await s.user.click(within(c).getByRole('button', { name: 'Reload' }));
    if (button !== '') await s.user.click(await screen.findByRole('button', { name: button }));
    await screen.findByText(version);
    await waitFor(() => {
      expect(document.activeElement).toBe(within(c).getByRole('button', { name: 'Send test' }));
    });
  });

  it('4: a save that lands after the page was left is not what opens next', async () => {
    const s = await open('payments', [point()]);
    let answer: () => void = () => undefined;
    s.save.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => {
            resolve({ contactPoint: point({ version: 8, etag: '8' }), changed: true });
          };
        }),
    );
    await s.user.type(nameBox(), '!');
    await s.user.click(save());
    await s.user.click(screen.getAllByRole('link', { name: 'Contact points' })[0] as HTMLElement);
    await s.user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await screen.findByRole('table', { name: 'Contact points' });
    await act(async () => {
      answer();
      await Promise.resolve();
    });
    s.contacts.reset([point({ version: 9, etag: '9', name: 'Newest' })]);
    act(() => {
      void s.router.navigate(`${BASE}/payments`);
    });
    expect(await screen.findByText('v9')).toBeTruthy();
    expect(nameBox().value).toBe('Newest');
  });
});

describe('first use (#763 §4.2, acceptance 1)', () => {
  const isDefault = async (): Promise<boolean> =>
    (await screen.findByRole<HTMLInputElement>('checkbox', { name: /^Default/ })).checked;

  it('preselects Default while there is none, without an unsaved change', async () => {
    const s = await open('new', []);
    await waitFor(async () => {
      expect(await isDefault()).toBe(true);
    });
    expect(screen.getByText('Used where Routing says “the default contact point”.')).toBeTruthy();
    await s.user.click(screen.getByRole('link', { name: 'Boards' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('/boards');
    });
  });

  it('does not when there is one, or the list is cut', async () => {
    await open('new', [point({ isDefault: true })]);
    expect(await isDefault()).toBe(false);
    cleanup();
    const api = new StubApi();
    vi.spyOn(api, 'listContactPoints').mockResolvedValue({ items: [], truncated: true });
    renderApp(`${BASE}/new`, { api });
    expect(await isDefault()).toBe(false);
  });

  /** Coming back, with the list read again. */
  async function back(s: Awaited<ReturnType<typeof open>>): Promise<void> {
    const list = vi.spyOn(s.api, 'listContactPoints');
    comeBack();
    await waitFor(() => {
      expect(list).toHaveBeenCalled();
    });
    await act(() => new Promise((r) => setTimeout(r, 50)));
  }

  it('stays the default when its lost create is in the list on return (#764 review r3 #1)', async () => {
    const s = await open('new', []);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await addSlack(s.user);
    expect(await isDefault()).toBe(true);
    s.create.mockImplementationOnce((body) => {
      s.contacts.create(body);
      return Promise.reject(new ApiError('network', 'm'));
    });
    s.get.mockRejectedValueOnce(new ApiError('network', 'm'));
    await s.user.click(save());
    await waitFor(() => {
      expect(s.get).toHaveBeenCalled();
    });
    await back(s);
    expect(await isDefault()).toBe(true);
    await s.user.click(save());
    expect(await screen.findByText(/Your first save went through/)).toBeTruthy();
    expect(await isDefault()).toBe(true);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' 2');
    await s.user.click(save());
    await waitFor(() => {
      expect(s.contacts.list().items).toMatchObject([{ name: 'Mine 2', isDefault: true }]);
    });
  });

  it('does not follow the list once the form is there (#764 review r3 #1)', async () => {
    const s = await open('new', []);
    await waitFor(async () => {
      expect(await isDefault()).toBe(true);
    });
    s.contacts.reset([point({ isDefault: true })]);
    await back(s);
    expect(await isDefault()).toBe(true);
    cleanup();
    const t = await open('new', [point({ isDefault: true })]);
    await waitFor(() => {
      expect(document.body.textContent).toContain('already has this role');
    });
    t.contacts.reset([]);
    await back(t);
    expect(await isDefault()).toBe(false);
  });

  it('reads again what uses it (#764 review r3)', async () => {
    const s = await open('payments', [point()]);
    expect(await screen.findByText(/^No alerts are sent here yet/)).toBeTruthy();
    s.contacts.reset([point()], {
      payments: { routes: [{ id: 'r', name: 'Pay', path: [], via: 'receiver' }] as never },
    });
    comeBack();
    await waitFor(() => {
      expect(screen.queryByText(/^No alerts are sent here yet/)).toBeNull();
    });
  });

  it('says when nothing is sent to a saved point', async () => {
    await open('payments', [point()]);
    expect(await screen.findByText(/^No alerts are sent here yet/)).toBeTruthy();
  });
});

describe('managed, leave guard (#763 §4.4, §4.9)', () => {
  it('shows a managed point read-only, with its test', async () => {
    const s = await open('payments', [point({ managedBy: 'provisioning:other' })]);
    expect(screen.getByText(/managed by the deployment/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Replace Webhook URL' })).toBeNull();
    await s.user.click(within(await card(/^Slack/)).getByRole('button', { name: 'Send test' }));
    expect(await screen.findByText(/^Sent\. Slack answered 200/)).toBeTruthy();
  });

  it('asks before it drops changes, and saves on Mod+S', async () => {
    const s = await open('payments', [point()]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await s.user.click(screen.getByRole('link', { name: 'Boards' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    expect(within(dialog).getByText(/to this contact point have not been saved/)).toBeTruthy();
    await s.user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(locationOf(s.router)).toContain(`${BASE}/payments`);
    await s.user.keyboard('{Control>}s{/Control}');
    expect(await screen.findByText('v8')).toBeTruthy();
  });

  it('keeps an integration it has no form for, and refuses one the server cannot show', async () => {
    const s = await open('payments', [
      point({
        integrations: [
          integration('f1', 'future', { token: saved(), mode: 'x' }),
          { uid: 'u1', kind: 'old', disabled: false, unsupported: true } as never,
        ],
      }),
    ]);
    expect(within(await card(/^future/)).getByText(/can’t edit it/)).toBeTruthy();
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await s.user.click(save());
    expect(await screen.findByRole('alert', { name: '1 thing to correct' })).toBeTruthy();
    expect(s.save).not.toHaveBeenCalled();
    await s.user.click(within(await card(/^old/)).getByRole('button', { name: 'Remove old' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove this integration?' });
    await s.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await s.user.click(save());
    await waitFor(() => {
      expect(s.save).toHaveBeenCalledTimes(1);
    });
    expect(settingsOf(s.save.mock.calls[0], 2)).toEqual({ token: saved(), mode: 'x' });
  });
});

describe('the health card (#765 §4.3, ALR-060, ALR-068)', () => {
  /** The card's lines, for one Slack integration s1 with this health. */
  async function lines(h: ContactPoint['health'], kinds = ['slack']): Promise<string[]> {
    const integrations = kinds.map((k, i) => integration(`${k}${String(i)}`, k));
    await open('payments', [point({ integrations, ...(h === undefined ? {} : { health: h }) })]);
    const region = await screen.findByRole('region', { name: 'Health' });
    return [...region.querySelectorAll('[data-line]')].map((e) => e.textContent);
  }
  const at = new Date();
  at.setHours(0, 1, 0, 0);
  const failure = (over: Partial<Failure> = {}): Failure => ({
    at: at.getTime(),
    integration: 'slack0',
    kind: 'slack',
    class: 'http_status',
    status: 429,
    ...over,
  });

  it('says when the last failure was, and why, after later deliveries', async () => {
    const week = {
      sent: 212,
      failed: 1,
      lastFailure: failure(),
      integrations: [weekRow('slack0')],
    };
    const got = await lines(health({ delivered: 3, failed: 0 }, week));
    expect(got).toEqual([
      expect.stringMatching(/Healthy$/),
      'Last hour: 3 sent, 0 failed tries',
      expect.stringMatching(/^Last 7 d: 212 sent · 1 failed \(Slack 429 at .*\d\d:01\)$/),
      'Slack was limiting requests (429).',
    ]);
  });

  it('counts 429, 429, then delivered as one message sent after two failed tries', async () => {
    const week = { sent: 1, failed: 0, integrations: [weekRow('slack0')] };
    expect(await lines(health({ delivered: 1, failed: 2 }, week))).toEqual([
      expect.stringMatching(/Some tries failed$/),
      'Last hour: 1 sent, 2 failed tries',
      'Last 7 d: 1 sent · 0 failed',
    ]);
  });

  it('names the integration whose last message failed, in a healthy hour', async () => {
    const week = {
      sent: 40,
      failed: 1,
      lastFailure: failure({ class: 'http_status', status: 404 }),
      integrations: [weekRow('slack0', true), weekRow('email1')],
    };
    const got = await lines(health({ delivered: 12, failed: 0 }, week), ['slack', 'email']);
    expect(got[0]).toMatch(/Last message failed: Slack$/);
    expect(got.at(-1)).toBe('This address no longer exists (404).');
    expect(got.join('\n').match(/Last message failed/g)).toHaveLength(1);
  });

  it('says a message was not sent, and forgets the mark on a delivery', async () => {
    const lastFailure = failure({ class: 'not_sent', reason: 'expired' });
    delete lastFailure.status;
    const hour = { delivered: 0, failed: 1, unsent: 1 };
    const got = await lines(
      health(hour, { failed: 1, lastFailure, integrations: [weekRow('slack0', true)] }),
    );
    expect(got[0]).toMatch(/Last message failed$/);
    expect(got[1]).toBe('Last hour: 0 sent, 0 failed tries, 1 message not sent');
    expect(got[3]).toBe('It could not be sent before its time ran out.');
    cleanup();
    const later = await lines(
      health(
        { ...hour, delivered: 1 },
        { sent: 1, failed: 1, lastFailure, integrations: [weekRow('slack0')] },
      ),
    );
    expect(later[0]).toMatch(/Some messages not sent$/);
    expect(later.join('\n')).not.toContain('Last message failed');
  });

  it("says nothing was sent after a paused rule's message expired", async () => {
    const week = { sent: 212, failed: 0, integrations: [weekRow('slack0')] };
    expect(await lines(health({ delivered: 0, failed: 0 }, week))).toEqual([
      expect.stringMatching(/Nothing sent in the last hour$/),
      'Last 7 d: 212 sent · 0 failed',
    ]);
  });

  it('names every kind whose last message failed, unless all did', async () => {
    const row = (marked: boolean): Parameters<typeof health>[1] => ({
      integrations: [weekRow('slack0', true), weekRow('email1', true), weekRow('webhook2', marked)],
    });
    const hour = { delivered: 3, failed: 2 };
    const some = await lines(health(hour, row(false)), ['slack', 'email', 'webhook']);
    expect(some[0]).toMatch(/Last message failed: Slack, Email$/);
    cleanup();
    const all = await lines(health(hour, row(true)), ['slack', 'email', 'webhook']);
    expect(all[0]).toMatch(/Last message failed$/);
  });

  it('dates a failure by the time of the answer, not of the time bar (review r1 #1)', async () => {
    // The time bar's anchor is 19 Nov 2026 13:03; the answer is read now.
    const early = Date.UTC(2026, 10, 19, 8, 2);
    const week = (at: number, since?: number) => ({
      failed: 1,
      lastFailure: failure({ at }),
      integrations: [weekRow('slack0')],
      ...(since === undefined ? {} : { since }),
    });
    const hour = { delivered: 1, failed: 0 };
    const old = await lines(health(hour, week(early, early)));
    expect(old[2]).toMatch(
      /^Since 19 Nov (\d{4} )?08:02: .*\(Slack 429 at 19 Nov (\d{4} )?08:02\)$/,
    );
    cleanup();
    const fresh = await lines(health(hour, week(Date.now())));
    expect(fresh[2]).toMatch(/\(Slack 429 at \d\d:\d\d\)$/);
  });

  it('drops the mark once the failing integration is disabled and saved (review r1 #2)', async () => {
    const week = { failed: 1, integrations: [weekRow('slack0', true), weekRow('email1')] };
    const s = await open('payments', [
      point({
        integrations: [integration('slack0', 'slack'), integration('email1', 'email')],
        health: health({ delivered: 3, failed: 0 }, week),
      }),
    ]);
    const region = await screen.findByRole('region', { name: 'Health' });
    expect(region.textContent).toContain('Last message failed: Slack');
    const c = await card(/^Slack/);
    await s.user.click(within(c).getByRole('button', { name: /^Slack/ }));
    await s.user.click(within(c).getByRole('checkbox', { name: 'Enabled' }));
    await s.user.click(save());
    await screen.findByText('v8');
    expect(region.textContent).not.toContain('Last message failed');
    expect(region.textContent).toContain('Healthy');
  });

  it("shows the last hour alone from an earlier release's replica", async () => {
    const old = health({ delivered: 0, failed: 2 });
    delete old.unsent;
    expect(await lines(old)).toEqual([
      expect.stringMatching(/Every try failed$/),
      'Last hour: 0 sent, 2 failed tries',
    ]);
  });
});
