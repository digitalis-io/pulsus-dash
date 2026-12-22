/** The contact point editor (#763 §4): secrets, errors, conflicts, lost answers, tests, first use. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../../api/StubApi';
import {
  ApiError,
  ContactConflictError,
  type ContactPoint,
  type ContactPointTestResult,
} from '../../../api/types';
import { integration, point, saved } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../../test/renderApp';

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
const save = () => screen.getByRole('button', { name: /^Save/ });

async function addSlack(user: User, url = URL_A): Promise<HTMLElement> {
  // With no integration yet the kinds are buttons.
  await user.click(await screen.findByRole('button', { name: /^Slack/ }));
  const c = await card(/^Slack/);
  await user.type(within(c).getByLabelText('Webhook URL'), url);
  return c;
}

const settingsOf = (call: readonly unknown[] | undefined, at: number): unknown =>
  (call?.[at] as { integrations: { settings: unknown }[] } | undefined)?.integrations[0]?.settings;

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
      JSON.stringify({ ...localStorage, ...sessionStorage }),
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
    const real = s.create.getMockImplementation();
    s.create.mockImplementationOnce(async (body) => {
      s.contacts.create(body);
      await Promise.resolve();
      throw new ApiError('network', 'm');
    });
    expect(real).toBeUndefined();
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
    let late: Parameters<StubApi['createContactPoint']>[0] | null = null;
    s.create.mockImplementationOnce((body) => {
      late = body;
      return Promise.reject(new ApiError('network', 'm'));
    });
    await s.user.click(save());
    expect(await screen.findByText('Not saved. Try again.')).toBeTruthy();
    // The first request lands after all.
    if (late !== null) s.contacts.create(late);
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

describe('save and send test (#763 §4.6, ALR-061)', () => {
  it('creates, then sends one test, and none on a remount', async () => {
    const s = await open('new', [point({ isDefault: true })]);
    await s.user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    const c = await addSlack(s.user);
    await s.user.click(within(c).getByRole('button', { name: 'Save and send test' }));
    expect(await screen.findByText(/^Sent\. Slack answered 200/)).toBeTruthy();
    expect(s.test).toHaveBeenCalledTimes(1);
    // What a reload would render: the same location with its state.
    const { pathname, search, state } = s.router.state.location;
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

describe('first use (#763 §4.2, acceptance 1)', () => {
  const isDefault = async (): Promise<boolean> =>
    (await screen.findByRole<HTMLInputElement>('checkbox', { name: /^Default/ })).checked;

  it('preselects Default while there is none, without an unsaved change', async () => {
    const s = await open('new', []);
    await waitFor(async () => {
      expect(await isDefault()).toBe(true);
    });
    expect(screen.getByText('Alerts go here unless a route says otherwise.')).toBeTruthy();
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
