/** Server errors on their fields, in words (#763 §4.5, acceptance 4). */
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasErrorText, mapErrors, roleError, withoutField } from './errors';
import { fieldRules, KINDS } from './kinds';

const ORDER = [
  { uid: 's1', kind: 'slack' },
  { uid: 'e1', kind: 'email' },
  { uid: 'w1', kind: 'webhook' },
  { uid: 'p1', kind: 'push' },
];

describe('errors map (#763 §4.5)', () => {
  it.each([
    ['/name', 'contact.name.invalid', null, '/name', 'Enter a name of 1 to 100 characters.'],
    [
      '/integrations/1/settings/to/0',
      'contact.to.invalid',
      'e1',
      '/to',
      'Enter email addresses such as oncall@example.com, each once, separated by commas.',
    ],
    [
      '/integrations/2/settings/url',
      'contact.url.https_required',
      'w1',
      '/url',
      'With OAuth2 the URL must start with https.',
    ],
    [
      '/integrations/2/settings/tls/clientKey',
      'contact.tls.clientKey.mismatch',
      'w1',
      '/tls/clientKey',
      'This key does not belong to the certificate.',
    ],
    [
      '/integrations/2/settings/headers/1/name',
      'contact.headers.name.invalid',
      'w1',
      '/headers',
      'Use letters, digits and hyphens; each name once, and not one the webhook sets itself.',
    ],
    [
      '/integrations/2/settings/auth/kind',
      'contact.webhook.rollout_pending',
      'w1',
      '/auth/kind',
      'Not all servers are upgraded yet. Save this once the upgrade has finished.',
    ],
    [
      '/integrations/1/settings/auth/password',
      'contact.secret.rebind_required',
      'e1',
      '/auth/password',
      'Enter it again: the saved one was set for a different server, account, token URL or source.',
    ],
    [
      '/integrations/3/settings',
      'contact.push.public_url_required',
      'p1',
      null,
      'Web push needs the server’s public address: ask the operator to set server.public_url.',
    ],
    [
      '/isHeartbeat',
      'contact.isHeartbeat.fallback',
      null,
      '/isHeartbeat',
      'One contact point can’t be both the fallback and the heartbeat.',
    ],
    [
      '/integrations/0/settings/new',
      'contact.settings.unknown',
      's1',
      null,
      'Not valid (contact.settings.unknown)',
    ],
    ['/what', 'contact.body.unknown', null, null, 'Not valid (contact.body.unknown)'],
  ])('%s %s', (pointer, messageKey, uid, field, text) => {
    expect(mapErrors([{ pointer, messageKey }], ORDER)).toEqual([
      expect.objectContaining({ uid, field, text, key: messageKey }),
    ]);
  });

  it('names the paging kinds of the contact point (#756)', () => {
    const text = (messageKey: string, ...kinds: string[]): string | undefined =>
      mapErrors(
        [{ pointer: '/isHeartbeat', messageKey }],
        kinds.map((kind, i) => ({ uid: `i${String(i)}`, kind })),
      )[0]?.text;
    const only = (name: string) => `A heartbeat can’t go to ${name}: it would stay open.`;
    expect(text('contact.isHeartbeat.pagerduty', 'slack', 'pagerduty')).toBe(only('PagerDuty'));
    expect(text('contact.isHeartbeat.incidentio', 'incidentio')).toBe(only('incident.io'));
    expect(text('contact.isHeartbeat.incidentio')).toBe(only('incident.io'));
    expect(text('contact.isHeartbeat.pagerduty', 'incidentio', 'pagerduty')).toBe(
      only('PagerDuty and incident.io'),
    );
    expect(text('contact.isHeartbeat.jira', 'jira', 'incidentio', 'pagerduty')).toBe(
      only('PagerDuty, incident.io and Jira'),
    );
    expect(text('contact.delivery.sendResolved.incidentio', 'incidentio')).toBe(
      'Always on for incident.io: what it opened closes only when the alert resolves.',
    );
    for (const kind of KINDS.filter((k) => k.incidents === true)) {
      expect(hasErrorText(`contact.isHeartbeat.${kind.kind}`)).toBe(true);
      expect(hasErrorText(`contact.delivery.sendResolved.${kind.kind}`)).toBe(true);
    }
    expect(hasErrorText('contact.isHeartbeat.slack')).toBe(false);
  });

  it('names the contact point that holds a role', () => {
    expect(roleError('default_taken', () => 'Ops')).toMatchObject({
      field: '/isDefault',
      text: 'Ops already has this role.',
    });
    expect(roleError('uid_taken', () => 'Ops')).toBeNull();
  });

  it('stays with its integration when another card is removed, and goes with an edit', () => {
    const errors = mapErrors(
      [
        { pointer: '/integrations/1/settings/to', messageKey: 'contact.to.invalid' },
        {
          pointer: '/integrations/2/settings/headers/0/name',
          messageKey: 'contact.headers.name.invalid',
        },
      ],
      ORDER,
    );
    // Card s1 goes: nothing refers to a position any more.
    expect(errors.map((e) => e.uid)).toEqual(['e1', 'w1']);
    expect(withoutField(errors, 's1', '/to')).toBe(errors);
    expect(withoutField(errors, 'e1', '/to').map((e) => e.uid)).toEqual(['w1']);
    expect(withoutField(errors, 'w1', '/headers').map((e) => e.uid)).toEqual(['e1']);
  });
});

/** Keys a form of this app cannot cause, or that are not messages (audit actions). */
const EXEMPT =
  /^contact\.(body\.|settings\.|(uid|version|etag|health|limitsState|managedBy)\.invalid|integrations\.(uid|disabled)\.invalid|templates\.$|isHeartbeat\.$|delivery\.sendResolved\.$)|^secret\.(create|delete|replace|set|inactive|invalid_form|dek_retire|kek_relabel|kek_rewrap)$/;

function goFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return goFiles(p);
    return p.endsWith('.go') && !p.endsWith('_test.go') ? [p] : [];
  });
}

describe('every server key (#763 acceptance 4)', () => {
  it('has a text or is exempt', () => {
    const root = join(process.cwd(), '..', 'server', 'internal');
    const keys = new Set(
      goFiles(root).flatMap((f) =>
        [...readFileSync(f, 'utf8').matchAll(/"((?:contact|secret)\.[A-Za-z0-9_.]+)"/g)].map(
          (m) => m[1] ?? '',
        ),
      ),
    );
    expect(keys.size).toBeGreaterThan(30);
    expect([...keys].filter((k) => !EXEMPT.test(k) && !hasErrorText(k)).sort()).toEqual([]);
  });

  it('has a text for every field of every form', () => {
    const keys = KINDS.flatMap((k) => [...fieldRules(k).keys()]);
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.filter((k) => !hasErrorText(k))).toEqual([]);
  });
});
