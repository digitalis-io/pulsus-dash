/** The kind registry (#763 §3.4): nothing lost in a round trip, and each kind's body and checks. */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FULL, saved } from '../../test/contactsKit';
import { invalidKey, splitList, type Form, type FormValue, type HeaderRow } from './form';
import { fieldRules, hintOf, KINDS, kindOf, type KindDef } from './kinds';
import { tc } from './t';

const kind = (k: string): KindDef => {
  const d = kindOf(k);
  if (d === undefined) throw new Error(`no kind ${k}`);
  return d;
};

/** The settings with every saved secret as keep: what an untouched save sends. */
function kept(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(kept);
  if (typeof v !== 'object' || v === null) return v;
  if ('set' in v) return { keep: true };
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, kept(x)]));
}

const secret = (value: string): FormValue => ({ op: 'set', value, status: null });
const KEY = 'B'.repeat(87);

/** Each kind's form filled in, and the body its server page documents. */
const FILLED: Readonly<Record<string, { form: Form; body: unknown }>> = {
  slack: {
    form: { '/url': secret('https://hooks.example.test/T0') },
    body: { url: { value: 'https://hooks.example.test/T0' } },
  },
  teams: {
    form: { '/url': secret('https://flow.example.test/x?sig=1') },
    body: { url: { value: 'https://flow.example.test/x?sig=1' } },
  },
  pagerduty: {
    form: {
      '/routingKey': secret('R'.repeat(32)),
      '/region': 'eu',
      '/severity': 'warning',
      '/customDetails': [
        { id: 'a', base: null, name: 'team', secret: false, value: 'sre', slot: { op: 'none' } },
      ],
    },
    body: {
      routingKey: { value: 'R'.repeat(32) },
      region: 'eu',
      severity: 'warning',
      customDetails: [{ key: 'team', value: 'sre' }],
    },
  },
  incidentio: {
    form: {
      '/url': ' https://api.incident.io/v2/alert_events/http/01J8Z3 ',
      '/token': secret('tok_1+/='),
    },
    body: {
      url: 'https://api.incident.io/v2/alert_events/http/01J8Z3',
      token: { value: 'tok_1+/=' },
    },
  },
  jira: {
    form: {
      '/url': ' https://your-site.example.test ',
      '/email': 'alerts@example.test',
      '/token': secret('tok_1+/='),
      '/project': 'OPS',
      '/extraFields': [
        {
          id: 'a',
          base: null,
          name: 'customfield_10042',
          secret: false,
          value: '{"value": "Platform"}',
          slot: { op: 'none' },
        },
      ],
    },
    // The issue type and the status are filled in, and sent: the server has no default for them.
    body: {
      url: 'https://your-site.example.test',
      email: 'alerts@example.test',
      token: { value: 'tok_1+/=' },
      project: 'OPS',
      issueType: 'Task',
      resolvedStatus: 'Done',
      extraFields: [{ key: 'customfield_10042', value: '{"value": "Platform"}' }],
    },
  },
  email: {
    form: {
      '/to': 'a@example.test, b@example.test',
      '/from': 'dash@example.test',
      '/host': 'smtp.example.test',
      '/port': '587',
      '/auth': true,
      '/auth/username': 'u',
      '/auth/password': secret(' p '),
      '/digest': true,
      '/digest/severities': 'SEV3, SEV4',
      '/digest/intervalSeconds': '600',
    },
    body: {
      to: ['a@example.test', 'b@example.test'],
      from: 'dash@example.test',
      host: 'smtp.example.test',
      port: 587,
      auth: { username: 'u', password: { value: ' p ' } },
      digest: { severities: ['SEV3', 'SEV4'], intervalSeconds: 600 },
    },
  },
  webhook: {
    form: {
      '/url': secret('https://hook.example.test/x'),
      '/method': 'PUT',
      '/auth/kind': 'bearer',
      '/auth/token': secret('t'),
      '/headers': [
        { id: 'a', base: null, name: 'X-A', secret: false, value: '1', slot: { op: 'none' } },
        {
          id: 'b',
          base: null,
          name: 'X-B',
          secret: true,
          value: '',
          slot: { op: 'set', value: 's', status: null },
        },
      ],
      '/signing': true,
      '/signing/secret': secret('0123456789abcdef'),
      '/maxAlerts': '10',
      '/tls/clientCert': secret('CERT'),
      '/tls/clientKey': secret('KEY'),
    },
    body: {
      url: { value: 'https://hook.example.test/x' },
      method: 'PUT',
      auth: { kind: 'bearer', token: { value: 't' } },
      headers: [
        { name: 'X-A', value: '1' },
        { name: 'X-B', secretValue: { value: 's' } },
      ],
      signing: { secret: { value: '0123456789abcdef' } },
      maxAlerts: 10,
      tls: { clientCert: { value: 'CERT' }, clientKey: { value: 'KEY' } },
    },
  },
  push: {
    form: {
      '/subscription/endpoint': secret('https://push.example.test/1'),
      '/subscription/keys/p256dh': secret(KEY),
      '/subscription/keys/auth': secret('A'.repeat(22)),
      '/urgency': 'high',
    },
    body: {
      subscription: {
        endpoint: { value: 'https://push.example.test/1' },
        keys: { p256dh: { value: KEY }, auth: { value: 'A'.repeat(22) } },
      },
      urgency: 'high',
    },
  },
};

describe('kind registry (#763 §3.4)', () => {
  it.each(Object.keys(FULL))('round trip: %s keeps every setting', (k) => {
    const d = kind(k);
    const settings = { ...FULL[k], x: 1 };
    expect(d.write(d.read(settings), settings)).toEqual(kept(settings));
  });

  it.each(Object.keys(FILLED))('writes the documented body of a new %s', (k) => {
    const d = kind(k);
    const form = { ...d.create(), ...FILLED[k]?.form };
    expect(d.check(form)).toEqual([]);
    expect(d.write(form, {})).toEqual(FILLED[k]?.body);
  });

  it('has one error per required field of an empty form, at its pointer', () => {
    expect(KINDS.length).toBeGreaterThan(0);
    for (const d of KINDS) {
      const empty = d.create();
      const want = d.fields
        .filter((f) => f.required === true && f.default === undefined && (f.when?.(empty) ?? true))
        .map((f) => ({ pointer: f.pointer, key: invalidKey(f.pointer) }));
      expect(want.length).toBeGreaterThan(0);
      expect(d.check(empty)).toEqual(want);
    }
  });

  it('has a form for every kind of the API', () => {
    const yaml = readFileSync(join(process.cwd(), '..', 'api', 'openapi.yaml'), 'utf8');
    const block = /\n {4}IntegrationWrite:\n(.*?)\n {4}\w/s.exec(yaml)?.[1] ?? '';
    const kinds = [...block.matchAll(/^ {10}(\w+): '#/gm)].map((m) => m[1]);
    expect(kinds.length).toBeGreaterThan(3);
    expect(KINDS.map((k) => k.kind).sort()).toEqual([...kinds].sort());
  });

  it('checks URLs, addresses, ranges and header names', () => {
    const w = kind('webhook');
    const bad = (form: Form, d = w): string[] =>
      d.check({ ...d.create(), ...form }).map((e) => `${e.pointer} ${e.key}`);
    const url = { '/url': secret('https://hook.example.test/x') };
    expect(bad({ '/url': secret('hook.example.test') })).toEqual(['/url contact.url.invalid']);
    expect(bad({ '/url': secret('https://u:p@hook.example.test') })).toEqual([
      '/url contact.url.invalid',
    ]);
    expect(bad({ '/url': secret('http://flow.example.test') }, kind('teams'))).toEqual([
      '/url contact.url.invalid',
    ]);
    expect(bad({ ...url, '/maxAlerts': '1001' })).toEqual(['/maxAlerts contact.maxAlerts.invalid']);
    const h = (name: string) => ({
      id: name,
      base: null,
      name,
      secret: false,
      value: '',
      slot: { op: 'none' as const },
    });
    expect(bad({ ...url, '/headers': [h('X-A'), h('x-a'), h('a b')] })).toEqual([
      '/headers/1/name contact.headers.name.invalid',
      '/headers/2/name contact.headers.name.invalid',
    ]);
    expect(bad({ ...url, '/tls/clientCert': secret('CERT') })).toEqual([
      '/tls/clientKey contact.secret.pair_required',
    ]);
    const mail = { '/host': 'h', '/from': 'a@b', '/to': 'a@b, nobody' };
    expect(bad(mail, kind('email'))).toEqual(['/to contact.to.invalid']);
  });

  it('refuses an empty plain value over a saved header secret (review r1 #3)', () => {
    const w = kind('webhook');
    const form = w.read({ url: saved(), headers: [{ name: 'X-Key', secretValue: saved() }] });
    const [row] = form['/headers'] as readonly HeaderRow[];
    const errors = (h: Partial<HeaderRow>): string[] =>
      w.check({ ...form, '/headers': [{ ...(row as HeaderRow), ...h }] }).map((e) => e.pointer);
    expect(errors({})).toEqual([]);
    expect(errors({ secret: false })).toEqual(['/headers/0/value']);
    // Renamed too: the saved secret is still what goes.
    expect(errors({ secret: false, name: 'X-B', slot: { op: 'none' } })).toEqual([
      '/headers/0/value',
    ]);
    expect(errors({ secret: false, value: 'v' })).toEqual([]);
  });

  it('checks a PagerDuty key and its custom details', () => {
    const p = kind('pagerduty');
    const row = (name: string, value = ''): HeaderRow => ({
      id: name,
      base: null,
      name,
      secret: false,
      value,
      slot: { op: 'none' },
    });
    const errors = (form: Form): string[] =>
      p
        .check({ ...p.create(), '/routingKey': secret('R'.repeat(32)), ...form })
        .map((e) => `${e.pointer} ${e.key}`);
    expect(errors({ '/routingKey': secret('R'.repeat(31)) })).toEqual([
      '/routingKey contact.routingKey.invalid',
    ]);
    const details = [
      row('team'),
      row('team'),
      row(''),
      row('labels'),
      row('Team', 'é'.repeat(513)),
    ];
    expect(errors({ '/customDetails': details })).toEqual([
      '/customDetails/1/key contact.customDetails.key.invalid',
      '/customDetails/2/key contact.customDetails.key.invalid',
      '/customDetails/3/key contact.customDetails.key.invalid',
      '/customDetails/4/value contact.customDetails.value.invalid',
    ]);
  });

  it('checks an incident.io source URL and token', () => {
    const d = kind('incidentio');
    const url = 'https://api.incident.io/v2/alert_events/http/01J8Z3K4M5';
    const errors = (u: string, token: string): string[] =>
      d.check({ '/url': u, '/token': secret(token) }).map((e) => `${e.pointer} ${e.key}`);
    expect(errors(url, 't')).toEqual([]);
    for (const bad of [
      `${url}?token=x`,
      `${url}/`,
      url.replace('https', 'http'),
      url.replace('api.', 'eu.'),
      url.replace('/http/', '/alertmanager/'),
      'https://api.incident.io/v2/alert_events/http/',
      '01J8Z3K4M5',
    ]) {
      expect(errors(bad, 't'), bad).toEqual(['/url contact.url.invalid']);
    }
    for (const bad of ['Bearer t', 'é', 't'.repeat(513)]) {
      expect(errors(url, bad), bad).toEqual(['/token contact.token.invalid']);
    }
    const rule = (key: string): string => tc(fieldRules(d).get(key) ?? 'contacts.error.other');
    expect(rule('contact.url.invalid')).toBe(
      'Paste the URL of an HTTP source, starting with https, without ?token=: api.incident.io/v2/alert_events/http/…',
    );
    expect(rule('contact.token.invalid')).toBe('Paste only the token, without Bearer or spaces.');
    // The token is asked for again with another source, and the old source keeps its alert.
    expect(d.fields.find((f) => f.pointer === '/url')).toMatchObject({ binds: '/token' });
  });

  it('has the fields of a Jira site, by where it is hosted (#757)', () => {
    const d = kind('jira');
    const fields = (form: Form): string[] =>
      d.fields.filter((f) => f.when?.({ ...d.create(), ...form }) ?? true).map((f) => f.pointer);
    expect(fields({})).toEqual([
      '/deployment',
      '/url',
      '/email',
      '/token',
      '/project',
      '/issueType',
      '/resolvedStatus',
      '/priority',
      '/extraFields',
    ]);
    expect(fields({ '/deployment': 'datacenter' })).not.toContain('/email');
    expect(d.create()).toMatchObject({
      '/deployment': 'cloud',
      '/issueType': 'Task',
      '/resolvedStatus': 'Done',
      '/priority': 'auto',
    });
    // Moved to Data Center: the email goes with the choice.
    const moved = { ...d.read(FULL['jira'] ?? {}), '/deployment': 'datacenter' };
    expect(d.write(moved, FULL['jira'] ?? {})).not.toHaveProperty('email');
    for (const p of ['/deployment', '/url', '/email']) {
      expect(d.fields.find((f) => f.pointer === p)).toMatchObject({ binds: '/token' });
    }
  });

  it('says where a Data Center token and site come from (#757 review r1 #8)', () => {
    const d = kind('jira');
    const hint = (pointer: string, deployment: string): string => {
      const f = d.fields.find((x) => x.pointer === pointer);
      const id =
        f === undefined ? undefined : hintOf(f, { ...d.create(), '/deployment': deployment });
      return id === undefined ? '' : tc(id);
    };
    expect(hint('/token', 'cloud')).toBe('');
    expect(hint('/token', 'datacenter')).toBe('A personal access token of the account.');
    expect(hint('/url', 'cloud')).toContain('atlassian.net');
    expect(hint('/url', 'datacenter')).toBe('Starting with https, with its path if it has one.');
    expect(tc(d.help)).toBe(
      'Use a token of an account that can create, comment on and move tickets.',
    );
    expect(tc('contacts.hint.extraFields')).toMatch(/Sent as typed: no secrets\.$/);
  });

  it('checks a Jira site, project and extra fields (#757)', () => {
    const d = kind('jira');
    const good: Form = {
      ...d.create(),
      '/url': 'https://your-site.example.test',
      '/email': 'a@example.test',
      '/token': secret('t'),
      '/project': 'OPS',
    };
    const errors = (form: Form): string[] =>
      d.check({ ...good, ...form }).map((e) => `${e.pointer} ${e.key}`);
    expect(errors({})).toEqual([]);
    expect(errors({ '/url': 'https://jira.example.test/jira' })).toEqual([]);
    for (const url of ['your-site.example.test', 'https://a.test/?x=1', 'https://a.test/#x']) {
      expect(errors({ '/url': url }), url).toEqual(['/url contact.url.invalid']);
    }
    for (const project of ['ops', 'OPS-12', '1OPS', 'O']) {
      expect(errors({ '/project': project }), project).toEqual([
        '/project contact.project.invalid',
      ]);
    }
    expect(errors({ '/email': 'nobody' })).toEqual(['/email contact.email.invalid']);
    expect(errors({ '/issueType': ' ' })).toEqual(['/issueType contact.issueType.invalid']);
    const row = (name: string, value = 'x'): HeaderRow => ({
      id: name,
      base: null,
      name,
      secret: false,
      value,
      slot: { op: 'none' },
    });
    const rows = [
      row('customfield_10042'),
      row('customfield_10042'),
      row('Team name'),
      row('labels'),
      row('duedate', ''),
    ];
    expect(errors({ '/extraFields': rows })).toEqual([
      '/extraFields/1/key contact.extraFields.key.invalid',
      '/extraFields/2/key contact.extraFields.key.invalid',
      '/extraFields/3/key contact.extraFields.key.invalid',
      '/extraFields/4/value contact.extraFields.value.invalid',
    ]);
    const rule = (key: string): string => tc(fieldRules(d).get(key) ?? 'contacts.error.other');
    expect(rule('contact.extraFields.key.invalid')).toMatch(
      /^Enter a field’s ID, such as customfield_/,
    );
    expect(rule('contact.extraFields.value.invalid')).toMatch(/1024 bytes/);
  });

  it('gives every kind an icon and a colour of its own', () => {
    expect(new Set(KINDS.map((k) => k.icon)).size).toBe(KINDS.length);
    expect(new Set(KINDS.map((k) => k.hue)).size).toBe(KINDS.length);
  });

  it('gives a limit counted in bytes as bytes', () => {
    expect(tc('contacts.rule.detailKey')).toContain('64 bytes');
    expect(tc('contacts.rule.clientId')).toContain('256 bytes');
    expect(tc('contacts.rule.audience')).toContain('2048 bytes');
    expect(tc('contacts.rule.detailValue')).toContain('1024 bytes');
  });

  it('splits addresses outside quotes', () => {
    expect(splitList('"Lee, Sam" <s@x.test>, b@x.test;\nc@x.test,')).toEqual([
      '"Lee, Sam" <s@x.test>',
      'b@x.test',
      'c@x.test',
    ]);
  });

  it('summarises without a secret', () => {
    const of = (k: string): string => kind(k).summary(kind(k).read(FULL[k] ?? {}));
    expect(of('slack')).toBe('Incoming webhook · ends 3f9a');
    expect(of('teams')).toBe('Workflows webhook');
    expect(of('pagerduty')).toBe('EU region · severity critical');
    expect(of('incidentio')).toBe('HTTP alert source · ends 3f9a');
    expect(of('jira')).toBe('OPS · Task · ends 3f9a');
    expect(of('email')).toBe('"Lee, Sam" <sam@example.test> +1');
    expect(of('webhook')).toBe('PUT · OAuth2 · signed · client certificate');
    expect(of('push')).toBe('Browser subscription');
    const s = kind('slack');
    expect(s.summary({ '/url': { op: 'set', value: 'sk-canary', status: saved('3f9a') } })).toBe(
      'Incoming webhook · ends 3f9a',
    );
  });
});
