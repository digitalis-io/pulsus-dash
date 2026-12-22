/** The draft of a contact point (#763 §3.3, §4.3, §4.4): what a save sends and what it never drops. */
import { describe, expect, it } from 'vitest';
import type { ContactPoint } from '../../api/types';
import { FULL, integration, point, saved } from '../../test/contactsKit';
import {
  changesOf,
  checkDraft,
  draftOf,
  rebase,
  removedBy,
  toBody,
  type ContactDraft,
} from './draft';
import { renameHeader, savedHeaders, type Form, type HeaderRow } from './form';

const json = (v: unknown): Record<string, unknown> => v as Record<string, unknown>;
const settings = (d: ContactDraft, i = 0): Record<string, unknown> =>
  json(json(toBody(d).integrations[i])['settings']);

/** `d` with fields of integration `i` changed. */
function edit(d: ContactDraft, form: Form, i = 0): ContactDraft {
  return {
    ...d,
    integrations: d.integrations.map((x, at) =>
      at === i && x.form !== null ? { ...x, form: { ...x.form, ...form } } : x,
    ),
  };
}

describe('unknown, unsupported (#763 §3.3)', () => {
  const cp = point({
    templates: { title: '{{ .Title }}' },
    future: { a: 1 },
    delivery: { retries: 3, timeoutSeconds: 10, sendResolved: true, jitter: 4 } as never,
    integrations: [
      integration('s1', 'slack', FULL['slack'], { note: 'n' }),
      integration('f1', 'future', { token: saved('9999'), mode: 'x' }),
    ],
    managedBy: 'someone',
    health: {} as never,
  });

  it('sends back everything it does not own, and no read-only member', () => {
    const b = json(toBody({ ...draftOf(cp), name: 'New' }));
    expect(b['templates']).toEqual({ title: '{{ .Title }}' });
    expect(b['future']).toEqual({ a: 1 });
    expect(b['delivery']).toEqual(cp.delivery);
    expect(b['integrations']).toEqual([
      { ...cp.integrations[0], settings: { url: { keep: true } } },
      cp.integrations[1],
    ]);
    expect(Object.keys(b).sort()).toEqual(
      [
        ...['uid', 'name', 'isDefault', 'isFallback', 'isHeartbeat'],
        ...['delivery', 'templates', 'integrations', 'future'],
      ].sort(),
    );
  });

  it('refuses a body with an integration the server cannot show', () => {
    const u = { uid: 'u1', kind: 'x', disabled: false, unsupported: true } as never;
    const d = draftOf(point({ integrations: [u] }));
    expect(checkDraft(d)).toEqual([
      { pointer: '/integrations/0', messageKey: 'contact.integrations.unsupported' },
    ]);
    expect(() => toBody(d)).toThrow();
  });
});

describe('choices, headers (#763 §4.3)', () => {
  const hook = (s: Record<string, unknown>) =>
    draftOf(point({ integrations: [integration('w1', 'webhook', { url: saved(), ...s })] }));

  it('drops the secret of a choice turned off, and restores it when it comes back', () => {
    const d = hook({ auth: { kind: 'bearer', token: saved() }, signing: { secret: saved() } });
    const none = edit(d, { '/auth/kind': 'none' });
    expect(settings(none)['auth']).toEqual({ kind: 'none' });
    expect(settings(edit(none, { '/auth/kind': 'bearer' }))['auth']).toEqual({
      kind: 'bearer',
      token: { keep: true },
    });
    expect(settings(edit(d, { '/signing': false }))['signing']).toBeNull();
  });

  it('clears both halves of a certificate', () => {
    const d = hook({ tls: { clientCert: saved(), clientKey: saved() } });
    const gone = { op: 'clear', status: saved() } as const;
    const out = settings(edit(d, { '/tls/clientCert': gone, '/tls/clientKey': gone }));
    expect(out['tls']).toEqual({ clientCert: null, clientKey: null });
  });

  it('leaves a header secret with its old name', () => {
    const base = { headers: [{ name: 'X-Key', secretValue: saved() }] };
    const d = hook(base);
    const rows = d.integrations[0]?.form?.['/headers'] as readonly HeaderRow[];
    const row = rows[0] as HeaderRow;
    expect(row.slot.op).toBe('keep');
    const names = savedHeaders(base);
    const other = renameHeader(row, 'X-Other', names);
    expect(other.slot).toEqual({ op: 'none' });
    const back = renameHeader(other, 'x-key', names);
    expect(back.slot.op).toBe('keep');
    expect(settings(edit(d, { '/headers': [back] }))['headers']).toEqual([
      { name: 'x-key', secretValue: { keep: true } },
    ]);
  });
});

describe.each(['pagerduty', 'incidentio'])('%s (#763, #754, #756)', (kind) => {
  const quiet = { retries: 5, timeoutSeconds: 10, sendResolved: false };

  it('sends resolved while the point has it, and as chosen once it is gone', () => {
    const d = draftOf(point({ delivery: quiet, integrations: [integration('s1', 'slack')] }));
    const pd = draftOf(point({ integrations: [integration('p1', kind)] })).integrations;
    expect(json(toBody(d))['delivery']).toEqual(quiet);
    const both = { ...d, integrations: [...d.integrations, ...pd] };
    expect(json(toBody(both))['delivery']).toEqual({ ...quiet, sendResolved: true });
    expect(json(toBody({ ...both, integrations: d.integrations }))['delivery']).toEqual(quiet);
  });

  it('is refused on the heartbeat point', () => {
    const d = draftOf(point({ isHeartbeat: true, integrations: [integration('p1', kind)] }));
    expect(checkDraft(d)).toEqual([
      { pointer: '/isHeartbeat', messageKey: `contact.isHeartbeat.${kind}` },
    ]);
  });
});

describe('rebase (#763 §4.4)', () => {
  const was = point({
    integrations: [integration('w1', 'webhook', { url: saved('beef'), method: 'POST' })],
  });
  const now = point({
    version: 8,
    etag: '8',
    name: 'Theirs',
    templates: { text: 'theirs' },
    future: 2,
    delivery: { retries: 1, timeoutSeconds: 10, sendResolved: true, jitter: 9 } as never,
    integrations: [
      integration(
        'w1',
        'webhook',
        { url: saved('beef'), method: 'POST', maxAlerts: 5, unowned: 'theirs' },
        { note: 'theirs' },
      ),
      integration('s2', 'slack'),
    ],
  });
  const mine: ContactDraft = { ...edit(draftOf(was), { '/method': 'PUT' }), name: 'Mine' };

  it('takes their roles, but for those I changed (#764 part B)', () => {
    const roles = (p: Record<string, unknown>) => rebase(mine, { ...now, ...p }).roles;
    expect(roles({ isDefault: true, isFallback: true })).toEqual({
      isDefault: true,
      isFallback: true,
      isHeartbeat: false,
    });
    const on: ContactDraft = { ...mine, roles: { ...mine.roles, isDefault: true } };
    expect(rebase(on, { ...now, isFallback: true }).roles).toMatchObject({
      isDefault: true,
      isFallback: true,
    });
    const had = draftOf({ ...was, isDefault: true });
    const off: ContactDraft = { ...had, roles: { ...had.roles, isDefault: false } };
    expect(rebase(off, { ...now, isDefault: true }).roles.isDefault).toBe(false);
    // Never moved away behind my back, and back again by my save.
    expect(rebase(had, now).roles.isDefault).toBe(false);
    // A create whose answer was lost: the draft is what the user wants.
    expect(rebase({ ...mine, base: null }, { ...now, isDefault: true }).roles.isDefault).toBe(
      false,
    );
  });

  it('keeps their templates, unknown members and un-owned settings, and my form', () => {
    const b = json(toBody(rebase(mine, now)));
    expect(b['name']).toBe('Mine');
    expect(b['templates']).toEqual({ text: 'theirs' });
    expect(b['future']).toBe(2);
    expect(b['delivery']).toEqual({ ...now.delivery, retries: 5 });
    expect(b['integrations']).toEqual([
      {
        uid: 'w1',
        kind: 'webhook',
        disabled: false,
        note: 'theirs',
        // `maxAlerts` is the form's own: empty in mine.
        settings: { url: { keep: true }, method: 'PUT', unowned: 'theirs' },
      },
    ]);
    expect(removedBy(mine, now)).toEqual(['Slack (Incoming webhook · ends 3f9a)']);
  });

  const without = (s: Record<string, unknown>): ContactPoint =>
    point({ version: 8, etag: '8', integrations: [integration('w1', 'webhook', s)] });

  it('asks again for a kept secret that is gone', () => {
    const d = rebase(mine, without({ url: { set: false } }));
    expect(d.integrations[0]?.form?.['/url']).toEqual({
      op: 'set',
      value: '',
      status: { set: false },
    });
    expect(checkDraft(d).map((e) => e.pointer)).toEqual(['/integrations/0/settings/url']);
  });

  it('asks again for a kept certificate pair that is gone', () => {
    const tls = { clientCert: saved(), clientKey: saved() };
    const d = draftOf(without({ url: saved(), tls }));
    const errors = checkDraft(rebase(d, without({ url: saved() })));
    expect(errors.map((e) => `${e.pointer} ${e.messageKey}`)).toEqual([
      '/integrations/0/settings/tls/clientCert contact.secret.pair_required',
      '/integrations/0/settings/tls/clientKey contact.secret.pair_required',
    ]);
  });

  it('asks again for the secrets of an integration they removed', () => {
    const d = rebase(mine, point({ integrations: [] }));
    expect(d.integrations[0]?.saved).toBe(false);
    expect(checkDraft(d).map((e) => e.pointer)).toEqual(['/integrations/0/settings/url']);
  });

  it('lists what they changed', () => {
    const at = '2026-12-02T10:00:00Z';
    const theirs = point({
      name: 'Renamed',
      isDefault: true,
      templates: { title: 'x' },
      delivery: { retries: 1, timeoutSeconds: 10, sendResolved: true },
      integrations: [
        integration('s1', 'slack', { url: saved('3f9a', at) }),
        integration('e1', 'email'),
      ],
    });
    expect(changesOf(point(), theirs)).toEqual([
      'Name: now “Renamed”',
      'Default: now on',
      'Delivery settings',
      'Message templates (theirs are kept)',
      'A secret of Slack (Incoming webhook · ends 3f9a) was replaced',
      'Added: Email ("Lee, Sam" <sam@example.test> +1)',
    ]);
    expect(changesOf(point(), point())).toEqual([]);
  });
});
