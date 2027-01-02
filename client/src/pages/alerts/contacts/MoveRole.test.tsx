/** Moving a role to the contact point being edited (#764 §4.8): one press, never blindly. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../../api/StubApi';
import { ApiError, type ContactPoint, type PolicyTree } from '../../../api/types';
import { integration, point } from '../../../test/contactsKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { renderApp } from '../../../test/renderApp';
import { comeBack, route } from '../../../test/routingKit';

vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const OPS = point({ uid: 'ops', name: 'Ops', isDefault: true, isFallback: true });
const HB = point({ uid: 'hb', name: 'Watch', isHeartbeat: true });
const THIRD = point({ uid: 'third', name: 'Third' });
const TREE: PolicyTree = { groupBy: ['alertname'], routes: [route('a', { name: 'Search' })] };

async function open(
  over: Partial<ContactPoint> = {},
  tree: PolicyTree = TREE,
  others: readonly ContactPoint[] = [OPS, HB, THIRD],
  path = 'payments',
) {
  const api = new StubApi();
  const contacts = await api.contacts();
  const via = { routeId: 'r', name: 'Search', path: ['root', 'r'], versions: ['8'] };
  contacts.reset([point(over), ...others], {
    ops: { routes: [{ ...via, explicit: false, viaDefault: true }] },
  });
  const routing = await api.routing();
  routing.reset(tree, 8);
  const move = vi.spyOn(api, 'moveRole');
  const save = vi.spyOn(api, 'saveContactPoint');
  const app = renderApp(`/t/demo/alerts/contact-points/${path}`, { api });
  await screen.findByRole('textbox', { name: 'Name' });
  await waitFor(() => {
    expect(document.body.textContent).toContain('already has this role');
  });
  return { ...app, api, contacts, routing, move, save };
}
type Kit = Awaited<ReturnType<typeof open>>;

const button = (role: string) => screen.queryByRole('button', { name: `Move here: ${role}` });
async function ask(s: Kit, role = 'Default'): Promise<HTMLElement> {
  await s.user.click(await screen.findByRole('button', { name: `Move here: ${role}` }));
  return screen.findByRole('dialog', { name: `Move ${role} here?` });
}
const press = (s: Kit, d: HTMLElement) =>
  s.user.click(within(d).getByRole('button', { name: 'Move here' }));
const gone = () =>
  waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
const has = (role: RegExp) =>
  screen.getByRole<HTMLInputElement>('checkbox', { name: role }).checked;
const rename = (s: Kit) => s.user.type(screen.getByRole('textbox', { name: 'Name' }), ' mine');
const press_save = (s: Kit) => s.user.click(screen.getByRole('button', { name: 'Save' }));

describe('move role (#764 §4.8)', () => {
  it.each([
    ['Default', 'default', 'isDefault', 'ops'],
    ['Fallback', 'fallback', 'isFallback', 'ops'],
    ['Heartbeat', 'heartbeat', 'isHeartbeat', 'hb'],
  ] as const)('%s: moves at once; what was typed stays unsaved', async (name, role, flag, from) => {
    const s = await open();
    await rename(s);
    await press(s, await ask(s, name));
    await gone();
    expect(s.move.mock.calls).toEqual([['payments', role, from]]);
    expect(has(new RegExp(`^${name}`))).toBe(true);
    expect(button(name)).toBeNull();
    expect(s.save).not.toHaveBeenCalled();
    expect(s.contacts.get('payments')).toMatchObject({ name: 'Payments', [flag]: true });
    await press_save(s);
    expect(await screen.findByText('v9')).toBeTruthy();
    expect(s.save.mock.calls).toHaveLength(1);
    expect(s.save.mock.calls[0]?.slice(0, 2)).toEqual(['payments', '8']);
    expect(s.save.mock.calls[0]?.[2]).toMatchObject({ name: 'Payments mine', [flag]: true });
  });

  it('is no unsaved change of its own', async () => {
    const s = await open();
    await press(s, await ask(s));
    await gone();
    expect(await screen.findByText('v8')).toBeTruthy();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('over a version that came between, the next save is a conflict, and mine keeps the role', async () => {
    const s = await open();
    await rename(s);
    const theirs = s.contacts.get('payments');
    s.contacts.reset([
      { ...theirs, version: 8, etag: '8', templates: { title: 'theirs' } },
      OPS,
      HB,
    ]);
    await press(s, await ask(s));
    await gone();
    await press_save(s);
    const d = await screen.findByRole('dialog', { name: /Someone else saved/ });
    expect(within(d).getByText(/Message templates/)).toBeTruthy();
    await s.user.click(within(d).getByRole('button', { name: 'Save mine as v10' }));
    expect(await screen.findByText('v10')).toBeTruthy();
    expect(s.contacts.get('payments')).toMatchObject({
      name: 'Payments mine',
      isDefault: true,
      templates: { title: 'theirs' },
    });
  });

  it('a role moved away elsewhere is not taken back by Save mine', async () => {
    const mine = point({ isDefault: true });
    const s = await open({ isDefault: true }, TREE, [point({ uid: 'ops', name: 'Ops' }), HB]);
    expect(has(/^Default/)).toBe(true);
    await rename(s);
    s.contacts.moveRole('ops', 'default', mine.uid);
    await press_save(s);
    const d = await screen.findByRole('dialog', { name: /Someone else saved/ });
    await s.user.click(within(d).getByRole('button', { name: 'Save mine as v9' }));
    expect(await screen.findByText('v9')).toBeTruthy();
    expect(s.contacts.get('payments')).toMatchObject({ name: 'Payments mine', isDefault: false });
    expect(s.contacts.get('ops').isDefault).toBe(true);
  });

  it('names the new holder when someone else moved it, and takes it only when told again', async () => {
    const s = await open();
    const d = await ask(s);
    s.contacts.moveRole('third', 'default', 'ops');
    // Coming back reads what it changes again; whom it is taken from stays as shown.
    comeBack();
    await press(s, d);
    expect(await within(d).findByText(/Third has this role now/)).toBeTruthy();
    expect(s.contacts.get('third').isDefault).toBe(true);
    await press(s, d);
    await gone();
    expect(s.move.mock.calls.map((c) => c[2])).toEqual(['ops', 'third']);
    expect(s.contacts.get('payments').isDefault).toBe(true);
  });

  it('says when nobody holds it any more', async () => {
    const s = await open();
    const d = await ask(s);
    s.contacts.reset([point(), HB, THIRD]);
    await press(s, d);
    expect(await within(d).findByText(/No contact point has this role now/)).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Move here' })).toBeNull();
    await s.user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /^Default/ }).disabled).toBe(
        false,
      );
    });
    expect(has(/^Default/)).toBe(false);
  });

  it('a lost answer is looked up, and repeated only by the user', async () => {
    const s = await open();
    const really = s.contacts.moveRole.bind(s.contacts);
    const lost = () => Promise.reject(new ApiError('network', 'm'));
    s.move.mockImplementationOnce(lost);
    const d = await ask(s);
    await press(s, d);
    expect(await within(d).findByText(/The server did not answer/)).toBeTruthy();
    expect(s.contacts.get('ops').isDefault).toBe(true);
    s.move.mockImplementationOnce((...a) => {
      really(...a);
      return lost();
    });
    await press(s, d);
    await gone();
    expect(has(/^Default/)).toBe(true);
    expect(s.contacts.get('payments').version).toBe(8);
  });

  it('gives the reason of any other refusal', async () => {
    const s = await open({ isHeartbeat: true }, TREE, [OPS]);
    s.move.mockRejectedValueOnce(
      new ApiError('invalid', 'm', {
        fields: [{ pointer: '/isHeartbeat', messageKey: 'contact.isHeartbeat.fallback' }],
      }),
    );
    const d = await ask(s, 'Fallback');
    await press(s, d);
    expect(await within(d).findByText(/can’t be both the fallback and the heartbeat/)).toBeTruthy();
  });

  it('is not offered where it cannot be done', async () => {
    await open({ managedBy: 'provisioning:heartbeat' });
    expect(button('Default')).toBeNull();
    cleanup();
    await open({}, TREE, [OPS, { ...HB, managedBy: 'provisioning:heartbeat' }]);
    expect(button('Default')).toBeTruthy();
    expect(button('Heartbeat')).toBeNull();
    cleanup();
    // A paging kind would take every heartbeat for an incident.
    for (const kind of ['pagerduty', 'incidentio', 'jira']) {
      await open({ integrations: [integration('p', kind)] });
      expect(button('Default')).toBeTruthy();
      expect(button('Heartbeat')).toBeNull();
      cleanup();
    }
    await open({}, TREE, [OPS], 'new');
    expect(button('Default')).toBeNull();
  });
});

describe('someone else’s save is never taken for the move (review r1 #1)', () => {
  /** A colleague frees the role, then gives it to payments in one save with other changes: v8. */
  const theirs = {
    ...point({
      name: 'Theirs',
      isDefault: true,
      version: 8,
      etag: '8',
      integrations: [integration('s1', 'slack'), integration('e2', 'email')],
    }),
  };
  const others = [{ ...OPS, isDefault: false }, HB];

  it.each(['answered as held already', 'found after a lost answer'])(
    '%s: the next save is a conflict',
    async (how) => {
      const s = await open();
      const d = await ask(s);
      s.contacts.reset([theirs, ...others]);
      if (how !== 'answered as held already') {
        s.move.mockRejectedValueOnce(new ApiError('network', 'm'));
      }
      await press(s, d);
      await gone();
      expect(has(/^Default/)).toBe(true);
      // Shown as it was read: not as their version with this page's fields.
      expect(screen.getByText('v7')).toBeTruthy();
      await rename(s);
      await press_save(s);
      const c = await screen.findByRole('dialog', { name: /Someone else saved/ });
      expect(within(c).getByText(/Theirs/)).toBeTruthy();
      expect(within(c).getByText(/Added: Email/)).toBeTruthy();
      expect(s.contacts.get('payments')).toMatchObject({ name: 'Theirs', version: 8 });
    },
  );

  it('a repeat of one’s own move goes on without one', async () => {
    const s = await open();
    await rename(s);
    const d = await ask(s);
    s.contacts.moveRole('payments', 'default', 'ops');
    await press(s, d);
    await gone();
    expect(await screen.findByText('v8')).toBeTruthy();
    await press_save(s);
    expect(await screen.findByText('v9')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('move, for the user (review r1 #4, #5, #6)', () => {
  it('leaves the focus on the role', async () => {
    const s = await open();
    await press(s, await ask(s));
    await gone();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: /^Default/ }));
    });
  });

  it.each([
    ['contact_point_managed', 'conflict', /^The deployment manages it/],
    ['', 'forbidden', /You may not change contact points/],
    ['', 'notFound', /This contact point does not exist/],
  ] as const)('says why not: %s %s', async (reason, kind, text) => {
    const s = await open();
    const d = await ask(s);
    s.move.mockRejectedValueOnce(
      new ApiError(kind, 'contact point conflict', { detail: { hint: { reason } } }),
    );
    await press(s, d);
    expect(await within(d).findByText(text)).toBeTruthy();
    expect(within(d).queryByText(/contact point conflict/)).toBeNull();
  });

  it('offers nothing when the deployment’s own has it now', async () => {
    const s = await open({}, TREE, [OPS, HB, { ...THIRD, managedBy: 'provisioning:heartbeat' }]);
    const d = await ask(s);
    s.contacts.reset([
      point(),
      { ...OPS, isDefault: false },
      { ...THIRD, isDefault: true, managedBy: 'provisioning:heartbeat' },
    ]);
    s.move.mockRejectedValueOnce(
      new ApiError('conflict', 'm', {
        detail: { hint: { reason: 'holder_changed', holder: { uid: 'third', name: 'Third' } } },
      }),
    );
    await press(s, d);
    expect(
      await within(d).findByText(/Third has this role now.*The deployment manages/),
    ).toBeTruthy();
    expect(within(d).queryByText(/Move it from there/)).toBeNull();
    expect(within(d).queryByRole('button', { name: 'Move here' })).toBeNull();
  });

  it('does not say that no alert moves while an older policy still uses the default', async () => {
    const s = await open({}, { ...TREE, receiver: 'third' });
    s.routing.reset({ ...TREE, receiver: 'third' }, 9);
    s.routing.lag = 8;
    const d = await ask(s);
    expect(await within(d).findByText(/go to Third, chosen there/)).toBeTruthy();
    expect(
      within(d).getByText(/Alerts still follow v8, which does.*until v9 is in use/),
    ).toBeTruthy();
    expect(within(d).queryByText(/changes no alerts/)).toBeNull();
  });
});

describe('move dialog (#764 §4.8)', () => {
  it('default, where routing uses it: what goes here from now on', async () => {
    const s = await open();
    const d = await ask(s);
    expect(
      await within(d).findByText(
        /Alerts that match no route go to the default contact point: Payments instead of Ops/,
      ),
    ).toBeTruthy();
    expect(await within(d).findByText(/These routes too: Search/)).toBeTruthy();
    expect(within(d).queryByText(/can’t send/)).toBeNull();
  });

  it('default, where routing names another: no alert moves', async () => {
    const s = await open({}, { ...TREE, receiver: 'third' });
    const d = await ask(s);
    expect(await within(d).findByText(/go to Third, chosen there.*changes no alerts/)).toBeTruthy();
    expect(within(d).getByRole('link', { name: 'Open Routing' }).getAttribute('href')).toContain(
      '/t/demo/alerts/routing',
    );
  });

  it('what it changes could not be read: says so, and can still move', async () => {
    const s = await open();
    const get = vi.spyOn(s.api, 'getPolicy').mockRejectedValue(new ApiError('unavailable', 'm'));
    const d = await ask(s);
    expect(await within(d).findByText(/Could not check what this changes/)).toBeTruthy();
    expect(within(d).queryByText(/changes no alerts|instead of/)).toBeNull();
    get.mockRestore();
    await s.user.click(within(d).getByRole('button', { name: 'Retry' }));
    expect(await within(d).findByText(/Payments instead of Ops/)).toBeTruthy();
    act(() => undefined);
    await press(s, d);
    await gone();
  });

  it('fallback, heartbeat, and one that cannot send', async () => {
    const off = { ...integration('s1', 'slack'), disabled: true };
    const s = await open({ integrations: [off] });
    let d = await ask(s, 'Fallback');
    expect(within(d).getByText(/Warnings about alerting itself come here/)).toBeTruthy();
    expect(within(d).getByText(/Payments has no enabled integration/)).toBeTruthy();
    await s.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    d = await ask(s, 'Heartbeat');
    expect(within(d).getByText(/The message sent every minute comes here/)).toBeTruthy();
    expect(s.move).not.toHaveBeenCalled();
  });
});
