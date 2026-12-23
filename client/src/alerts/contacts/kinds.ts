/**
 * The integration kinds the editor has a form for (#763 §3.4): one entry each, so adding a kind is
 * adding an entry (and its strings and icon) here. A kind of the API without an entry is still
 * listed, tested, disabled and removed, and its settings are kept as they are.
 */
import {
  checkForm,
  invalidKey,
  readForm,
  secretAt,
  splitList,
  writeForm,
  type FieldDef,
  type FieldIssue,
  type FieldOption,
  type Form,
  type HeaderRow,
  type Json,
} from './form';
import { savedStatus } from './secret';
import { tc, type ContactsMessageId } from './t';

export type KindIconName =
  'hash' | 'mail' | 'webhook' | 'smartphone' | 'siren' | 'users' | 'flame' | 'ticket';

export interface KindDef {
  readonly kind: string;
  readonly label: ContactsMessageId;
  /** What it sends, in the Add menu. */
  readonly what: ContactsMessageId;
  /** Where its values come from. */
  readonly help: ContactsMessageId;
  readonly icon: KindIconName;
  /** `--section-hue-N`: which kind it is, never a state (VL-003). */
  readonly hue: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  readonly fields: readonly FieldDef[];
  /** Opens something that only a resolve closes: send resolved stays on, no heartbeat. */
  readonly incidents?: true;
  /** What it opens is a ticket: nobody is paged, and a test closes its own. */
  readonly tickets?: true;
  readonly create: () => Form;
  readonly read: (settings: Json) => Form;
  /** The settings with the form's changes, over the settings as read. */
  readonly write: (form: Form, base: Json) => Json;
  readonly check: (form: Form) => readonly FieldIssue[];
  /** One line about the settings, never a secret beyond its last 4 characters. */
  readonly summary: (form: Form) => string;
}

function define(
  k: Pick<
    KindDef,
    | 'kind'
    | 'label'
    | 'what'
    | 'help'
    | 'icon'
    | 'hue'
    | 'fields'
    | 'incidents'
    | 'tickets'
    | 'summary'
  >,
): KindDef {
  const { fields } = k;
  return {
    ...k,
    create: () => readForm(fields, {}),
    read: (settings) => readForm(fields, settings),
    write: (form, base) => writeForm(fields, form, base),
    check: (form) => checkForm(fields, form),
  };
}

const is =
  (pointer: string, value: string | boolean) =>
  (f: Form): boolean =>
    f[pointer] === value;
const not =
  (pointer: string, value: string) =>
  (f: Form): boolean =>
    f[pointer] !== value;
const option = (id: string, label: ContactsMessageId): FieldOption => ({ id, label });
const text = (f: Form, pointer: string): string => {
  const v = f[pointer];
  return typeof v === 'string' ? v : '';
};

const ends = (form: Form, pointer: string): readonly string[] => {
  const last4 = savedStatus(secretAt(form, pointer))?.last4;
  return last4 === undefined ? [] : [tc('contacts.summary.ends', { last4 })];
};
const line = (...parts: readonly string[]): string => parts.filter((p) => p !== '').join(' · ');

const HOST = /^[A-Za-z0-9:.-]{1,253}$/;
const TOKEN = /^[A-Za-z0-9-]{1,64}$/;

const slack = define({
  kind: 'slack',
  label: 'contacts.kind.slack',
  what: 'contacts.kind.slack.what',
  help: 'contacts.kind.slack.help',
  icon: 'hash',
  hue: 3,
  fields: [
    {
      pointer: '/url',
      type: 'secret',
      label: 'contacts.field.url.webhook',
      rule: 'contacts.rule.slackUrl',
      required: true,
      url: 'any',
      trim: true,
    },
  ],
  summary: (f) => line(tc('contacts.summary.slack'), ...ends(f, '/url')),
});

const teams = define({
  kind: 'teams',
  label: 'contacts.kind.teams',
  what: 'contacts.kind.teams.what',
  help: 'contacts.kind.teams.help',
  icon: 'users',
  hue: 2,
  fields: [
    {
      pointer: '/url',
      type: 'secret',
      label: 'contacts.field.url.webhook',
      rule: 'contacts.rule.teamsUrl',
      required: true,
      url: 'https',
      trim: true,
    },
  ],
  summary: () => tc('contacts.summary.teams'),
});

const pagerduty = define({
  kind: 'pagerduty',
  label: 'contacts.kind.pagerduty',
  what: 'contacts.kind.pagerduty.what',
  help: 'contacts.kind.pagerduty.help',
  icon: 'siren',
  hue: 5,
  incidents: true,
  fields: [
    {
      pointer: '/routingKey',
      type: 'secret',
      label: 'contacts.field.routingKey',
      rule: 'contacts.rule.routingKey',
      required: true,
      test: /^[A-Za-z0-9]{32}$/,
      trim: true,
      wide: true,
      moved: 'contacts.incidents.moved',
    },
    {
      pointer: '/region',
      type: 'select',
      label: 'contacts.field.region',
      rule: 'contacts.rule.region',
      default: 'us',
      options: [
        { id: 'us', label: { text: 'US' } },
        { id: 'eu', label: { text: 'EU' } },
      ],
      moved: 'contacts.incidents.moved',
    },
    {
      pointer: '/severity',
      type: 'select',
      label: 'contacts.field.severity',
      rule: 'contacts.rule.severity',
      default: 'auto',
      options: [
        option('auto', 'contacts.option.fromAlert'),
        option('critical', 'contacts.option.critical'),
        option('error', 'contacts.option.error'),
        option('warning', 'contacts.option.warning'),
        option('info', 'contacts.option.info'),
      ],
    },
    {
      pointer: '/customDetails',
      type: 'details',
      label: 'contacts.field.details',
      rule: 'contacts.rule.details',
      reserved: ['text', 'firing', 'resolved', 'labels', 'reason', 'incident'],
      advanced: true,
    },
  ],
  summary: (f) =>
    tc('contacts.summary.pagerduty', {
      region: text(f, '/region').toUpperCase(),
      severity: text(f, '/severity'),
    }),
});

const incidentio = define({
  kind: 'incidentio',
  label: 'contacts.kind.incidentio',
  what: 'contacts.kind.incidentio.what',
  help: 'contacts.kind.incidentio.help',
  icon: 'flame',
  hue: 7,
  incidents: true,
  fields: [
    {
      pointer: '/url',
      type: 'text',
      label: 'contacts.field.url.source',
      rule: 'contacts.rule.sourceUrl',
      required: true,
      url: 'https',
      test: /^https:\/\/api\.incident\.io\/v2\/alert_events\/http\/[A-Za-z0-9_-]{1,64}$/,
      binds: '/token',
      moved: 'contacts.incidents.moved',
    },
    {
      pointer: '/token',
      type: 'secret',
      label: 'contacts.field.token',
      rule: 'contacts.rule.sourceToken',
      required: true,
      test: /^[!-~]{1,512}$/,
      trim: true,
      wide: true,
    },
  ],
  summary: (f) => line(tc('contacts.summary.incidentio'), ...ends(f, '/token')),
});

const onDataCenter = is('/deployment', 'datacenter');

const jira = define({
  kind: 'jira',
  label: 'contacts.kind.jira',
  what: 'contacts.kind.jira.what',
  help: 'contacts.kind.jira.help',
  icon: 'ticket',
  hue: 8,
  incidents: true,
  tickets: true,
  fields: [
    {
      pointer: '/deployment',
      type: 'select',
      label: 'contacts.field.hosted',
      rule: 'contacts.rule.hosted',
      default: 'cloud',
      options: [
        option('cloud', 'contacts.option.jiraCloud'),
        option('datacenter', 'contacts.option.dataCenter'),
      ],
      binds: '/token',
    },
    {
      pointer: '/url',
      type: 'text',
      label: 'contacts.field.site',
      hint: (f) => (onDataCenter(f) ? 'contacts.hint.siteDataCenter' : 'contacts.hint.site'),
      rule: 'contacts.rule.site',
      required: true,
      url: 'any',
      wide: false,
      test: /^[^?#]+$/,
      binds: '/token',
      moved: 'contacts.incidents.moved',
    },
    {
      pointer: '/email',
      type: 'text',
      label: 'contacts.field.account',
      rule: 'contacts.rule.account',
      required: true,
      test: /^[^\s@:]+@[^\s@:]+$/,
      when: not('/deployment', 'datacenter'),
      binds: '/token',
    },
    {
      pointer: '/token',
      type: 'secret',
      label: 'contacts.field.apiToken',
      hint: (f) => (onDataCenter(f) ? 'contacts.hint.accessToken' : undefined),
      rule: 'contacts.rule.sourceToken',
      required: true,
      test: /^[!-~]{1,1024}$/,
      trim: true,
    },
    {
      pointer: '/project',
      type: 'text',
      label: 'contacts.field.project',
      hint: 'contacts.hint.project',
      rule: 'contacts.rule.project',
      required: true,
      test: /^[A-Z][A-Z0-9_]{1,254}$/,
    },
    {
      pointer: '/issueType',
      type: 'text',
      label: 'contacts.field.issueType',
      rule: 'contacts.rule.issueType',
      required: true,
      default: 'Task',
    },
    {
      pointer: '/resolvedStatus',
      type: 'text',
      label: 'contacts.field.resolvedStatus',
      hint: 'contacts.hint.resolvedStatus',
      rule: 'contacts.rule.resolvedStatus',
      required: true,
      default: 'Done',
    },
    {
      pointer: '/priority',
      type: 'select',
      label: 'contacts.field.priority',
      rule: 'contacts.rule.priority',
      default: 'auto',
      options: [
        option('auto', 'contacts.option.priorityAuto'),
        option('none', 'contacts.option.priorityNone'),
      ],
    },
    {
      pointer: '/extraFields',
      type: 'details',
      label: 'contacts.field.extraFields',
      hint: 'contacts.hint.extraFields',
      rule: 'contacts.rule.extraFields',
      reserved: ['project', 'issuetype', 'summary', 'description', 'labels'],
      test: /^(customfield_[0-9]{1,10}|[A-Za-z]{1,64})$/,
      rows: {
        words: 'contacts.extra',
        name: 'contacts.rule.extraKey',
        value: 'contacts.rule.extraValue',
      },
      advanced: true,
    },
  ],
  summary: (f) => line(text(f, '/project'), text(f, '/issueType'), ...ends(f, '/token')),
});

const encrypted = not('/security', 'none');
const signedIn = (f: Form): boolean => encrypted(f) && f['/auth'] === true;

const email = define({
  kind: 'email',
  label: 'contacts.kind.email',
  what: 'contacts.kind.email.what',
  help: 'contacts.kind.email.help',
  icon: 'mail',
  hue: 1,
  fields: [
    {
      pointer: '/to',
      type: 'addresses',
      label: 'contacts.field.to',
      hint: 'contacts.hint.addresses',
      rule: 'contacts.rule.addresses',
      required: true,
    },
    {
      pointer: '/cc',
      type: 'addresses',
      label: 'contacts.field.cc',
      rule: 'contacts.rule.addresses',
    },
    {
      pointer: '/from',
      type: 'text',
      label: 'contacts.field.from',
      rule: 'contacts.rule.from',
      required: true,
      test: /^.+@[^\s@]+$/,
      wide: true,
    },
    {
      pointer: '/host',
      type: 'text',
      label: 'contacts.field.host',
      rule: 'contacts.rule.host',
      required: true,
      test: HOST,
      binds: '/auth/password',
    },
    {
      pointer: '/port',
      type: 'number',
      label: 'contacts.field.port',
      hint: 'contacts.hint.port',
      rule: 'contacts.rule.port',
      min: 1,
      max: 65535,
      binds: '/auth/password',
    },
    {
      pointer: '/security',
      type: 'select',
      label: 'contacts.field.security',
      rule: 'contacts.rule.security',
      default: 'starttls',
      options: [
        option('starttls', 'contacts.option.starttls'),
        option('tls', 'contacts.option.tls'),
        option('none', 'contacts.option.none'),
      ],
      binds: '/auth/password',
    },
    {
      pointer: '/auth',
      type: 'switch',
      label: 'contacts.field.signIn',
      rule: 'contacts.rule.signIn',
      off: null,
      when: encrypted,
    },
    {
      pointer: '/auth/username',
      type: 'text',
      label: 'contacts.field.username',
      rule: 'contacts.rule.username',
      required: true,
      when: signedIn,
    },
    {
      pointer: '/auth/password',
      type: 'secret',
      label: 'contacts.field.password',
      rule: 'contacts.rule.password',
      required: true,
      when: signedIn,
    },
    {
      pointer: '/digest',
      type: 'switch',
      label: 'contacts.field.digest',
      rule: 'contacts.rule.digest',
    },
    {
      pointer: '/digest/severities',
      type: 'list',
      label: 'contacts.field.severities',
      hint: 'contacts.hint.severities',
      rule: 'contacts.rule.severities',
      required: true,
      when: is('/digest', true),
    },
    {
      pointer: '/digest/intervalSeconds',
      type: 'number',
      label: 'contacts.field.digestEvery',
      rule: 'contacts.rule.digestEvery',
      required: true,
      min: 60,
      max: 86400,
      when: is('/digest', true),
    },
    {
      pointer: '/helo',
      type: 'text',
      label: 'contacts.field.helo',
      rule: 'contacts.rule.helo',
      advanced: true,
    },
    {
      pointer: '/tls/serverName',
      type: 'text',
      label: 'contacts.field.serverName',
      rule: 'contacts.rule.serverName',
      advanced: true,
      when: encrypted,
      binds: '/auth/password',
    },
    {
      pointer: '/tls/caCertPem',
      type: 'pem',
      label: 'contacts.field.ca',
      rule: 'contacts.rule.ca',
      advanced: true,
      when: encrypted,
      binds: '/auth/password',
    },
  ],
  summary: (f) => {
    const to = splitList(text(f, '/to'));
    const [first = ''] = to;
    return to.length > 1 ? tc('contacts.summary.more', { first, n: to.length - 1 }) : first;
  },
});

const oauth2 = is('/auth/kind', 'oauth2');
const AUTH_KINDS = [
  option('none', 'contacts.option.authNone'),
  option('basic', 'contacts.option.basic'),
  option('bearer', 'contacts.option.bearer'),
  option('oauth2', 'contacts.option.oauth2'),
];
const AUTH_SUMMARY: Readonly<Record<string, string>> = { basic: 'Basic', oauth2: 'OAuth2' };

const webhook = define({
  kind: 'webhook',
  label: 'contacts.kind.webhook',
  what: 'contacts.kind.webhook.what',
  help: 'contacts.kind.webhook.help',
  icon: 'webhook',
  hue: 4,
  fields: [
    {
      pointer: '/url',
      type: 'secret',
      label: 'contacts.field.url',
      rule: 'contacts.rule.url',
      required: true,
      url: 'any',
      trim: true,
    },
    {
      pointer: '/method',
      type: 'select',
      label: 'contacts.field.method',
      rule: 'contacts.rule.method',
      default: 'POST',
      options: [
        { id: 'POST', label: { text: 'POST' } },
        { id: 'PUT', label: { text: 'PUT' } },
      ],
    },
    {
      pointer: '/auth/kind',
      type: 'select',
      label: 'contacts.field.auth',
      rule: 'contacts.rule.auth',
      default: 'none',
      options: AUTH_KINDS,
    },
    {
      pointer: '/auth/username',
      type: 'text',
      label: 'contacts.field.username',
      rule: 'contacts.rule.basicUser',
      required: true,
      test: /^[^:]+$/,
      when: is('/auth/kind', 'basic'),
    },
    {
      pointer: '/auth/password',
      type: 'secret',
      label: 'contacts.field.password',
      rule: 'contacts.rule.password',
      required: true,
      when: is('/auth/kind', 'basic'),
    },
    {
      pointer: '/auth/token',
      type: 'secret',
      label: 'contacts.field.token',
      rule: 'contacts.rule.token',
      required: true,
      when: is('/auth/kind', 'bearer'),
    },
    {
      pointer: '/auth/tokenUrl',
      type: 'text',
      label: 'contacts.field.tokenUrl',
      rule: 'contacts.rule.tokenUrl',
      required: true,
      url: 'https',
      test: /^[^#]+$/,
      when: oauth2,
      binds: '/auth/clientSecret',
    },
    {
      pointer: '/auth/clientId',
      type: 'text',
      label: 'contacts.field.clientId',
      rule: 'contacts.rule.clientId',
      required: true,
      when: oauth2,
    },
    {
      pointer: '/auth/clientSecret',
      type: 'secret',
      label: 'contacts.field.clientSecret',
      rule: 'contacts.rule.clientSecret',
      required: true,
      when: oauth2,
    },
    {
      pointer: '/auth/scopes',
      type: 'list',
      label: 'contacts.field.scopes',
      hint: 'contacts.hint.scopes',
      rule: 'contacts.rule.scopes',
      when: oauth2,
    },
    {
      pointer: '/auth/audience',
      type: 'text',
      label: 'contacts.field.audience',
      rule: 'contacts.rule.audience',
      when: oauth2,
    },
    {
      pointer: '/auth/clientAuth',
      type: 'select',
      label: 'contacts.field.clientAuth',
      rule: 'contacts.rule.clientAuth',
      default: 'basic',
      options: [
        option('basic', 'contacts.option.clientBasic'),
        option('body', 'contacts.option.clientBody'),
      ],
      when: oauth2,
    },
    {
      pointer: '/headers',
      type: 'headers',
      label: 'contacts.field.headers',
      rule: 'contacts.rule.headers',
    },
    {
      pointer: '/signing',
      type: 'switch',
      label: 'contacts.field.signing',
      rule: 'contacts.rule.signing',
      off: null,
      advanced: true,
    },
    {
      pointer: '/signing/secret',
      type: 'secret',
      label: 'contacts.field.signingSecret',
      rule: 'contacts.rule.signingSecret',
      required: true,
      test: /^[^]{16,}$/,
      advanced: true,
      when: is('/signing', true),
    },
    {
      pointer: '/signing/header',
      type: 'text',
      label: 'contacts.field.signatureHeader',
      rule: 'contacts.rule.signatureHeader',
      test: TOKEN,
      advanced: true,
      when: is('/signing', true),
    },
    {
      pointer: '/signing/timestampHeader',
      type: 'text',
      label: 'contacts.field.timestampHeader',
      rule: 'contacts.rule.signatureHeader',
      test: TOKEN,
      advanced: true,
      when: is('/signing', true),
    },
    {
      pointer: '/tls/clientCert',
      pair: '/tls/clientKey',
      type: 'certificate',
      label: 'contacts.field.certificate',
      rule: 'contacts.rule.certificate',
      pairRule: 'contacts.rule.key',
      advanced: true,
    },
    {
      pointer: '/tls/serverName',
      type: 'text',
      label: 'contacts.field.serverName',
      rule: 'contacts.rule.serverName',
      advanced: true,
    },
    {
      pointer: '/tls/caCertPem',
      type: 'pem',
      label: 'contacts.field.ca',
      rule: 'contacts.rule.ca',
      advanced: true,
      binds: '/auth/clientSecret',
    },
    {
      pointer: '/maxAlerts',
      type: 'number',
      label: 'contacts.field.maxAlerts',
      hint: 'contacts.hint.maxAlerts',
      rule: 'contacts.rule.maxAlerts',
      min: 0,
      max: 1000,
      advanced: true,
    },
  ],
  summary: (f) => {
    const auth = text(f, '/auth/kind');
    return line(
      text(f, '/method'),
      auth === 'bearer' ? tc('contacts.summary.bearer') : (AUTH_SUMMARY[auth] ?? ''),
      f['/signing'] === true ? tc('contacts.summary.signed') : '',
      ['keep', 'set'].includes(secretAt(f, '/tls/clientCert').op)
        ? tc('contacts.summary.certificate')
        : '',
    );
  },
});

const push = define({
  kind: 'push',
  label: 'contacts.kind.push',
  what: 'contacts.kind.push.what',
  help: 'contacts.kind.push.help',
  icon: 'smartphone',
  hue: 6,
  fields: [
    {
      pointer: '/subscription/endpoint',
      type: 'secret',
      label: 'contacts.field.endpoint',
      rule: 'contacts.rule.url',
      required: true,
      url: 'any',
      trim: true,
    },
    {
      pointer: '/subscription/keys/p256dh',
      type: 'secret',
      label: 'contacts.field.p256dh',
      rule: 'contacts.rule.p256dh',
      required: true,
      test: /^[A-Za-z0-9_-]{87}$/,
      trim: true,
    },
    {
      pointer: '/subscription/keys/auth',
      type: 'secret',
      label: 'contacts.field.pushAuth',
      rule: 'contacts.rule.pushAuth',
      required: true,
      test: /^[A-Za-z0-9_-]{22}$/,
      trim: true,
    },
    {
      pointer: '/ttlSeconds',
      type: 'number',
      label: 'contacts.field.ttl',
      rule: 'contacts.rule.ttl',
      min: 0,
      max: 2419200,
      advanced: true,
    },
    {
      pointer: '/urgency',
      type: 'select',
      label: 'contacts.field.urgency',
      rule: 'contacts.rule.urgency',
      default: 'auto',
      options: [
        option('auto', 'contacts.option.auto'),
        option('very-low', 'contacts.option.veryLow'),
        option('low', 'contacts.option.low'),
        option('normal', 'contacts.option.normal'),
        option('high', 'contacts.option.high'),
      ],
      advanced: true,
    },
  ],
  summary: () => tc('contacts.summary.push'),
});

/** Every kind with a form, in the order the Add menu lists them. */
export const KINDS: readonly KindDef[] = [
  slack,
  teams,
  pagerduty,
  incidentio,
  jira,
  email,
  webhook,
  push,
];

export function kindOf(kind: string): KindDef | undefined {
  return KINDS.find((k) => k.kind === kind);
}

/** The kind's name: a kind without an entry shows its raw name. */
export function kindLabel(kind: string): string {
  const k = kindOf(kind);
  return k === undefined ? kind : tc(k.label);
}

/**
 * The names of the kinds of `integrations` that open something (`incidents`), as one phrase:
 * "PagerDuty, incident.io and Jira"; empty when there is none.
 */
export function incidentNames(integrations: readonly { readonly kind: string }[]): string {
  const names = KINDS.filter(
    (k) => k.incidents === true && integrations.some((i) => i.kind === k.kind),
  ).map((k) => tc(k.label));
  const last = names.pop() ?? '';
  return names.length === 0 ? last : tc('contacts.incidents.and', { a: names.join(', '), b: last });
}

/** The rule text of every field's `.invalid` key, a header's members and a pair's key included. */
export function fieldRules(k: KindDef): ReadonlyMap<string, ContactsMessageId> {
  const out = new Map<string, ContactsMessageId>();
  for (const f of k.fields) {
    out.set(invalidKey(f.pointer), f.rule);
    if (f.pair !== undefined) out.set(invalidKey(f.pair), f.pairRule ?? f.rule);
    if (f.type === 'details') {
      out.set(invalidKey(`${f.pointer}/key`), f.rows?.name ?? 'contacts.rule.detailKey');
      out.set(invalidKey(`${f.pointer}/value`), f.rows?.value ?? 'contacts.rule.detailValue');
    }
    if (f.type === 'headers') {
      out.set(invalidKey(`${f.pointer}/name`), 'contacts.rule.headerName');
      out.set(invalidKey(`${f.pointer}/value`), 'contacts.rule.headerValue');
      out.set(invalidKey(`${f.pointer}/secretValue`), 'contacts.rule.headerValue');
    }
  }
  return out;
}

/** A field's hint, as the form is now. */
export function hintOf(f: FieldDef, form: Form): ContactsMessageId | undefined {
  return typeof f.hint === 'function' ? f.hint(form) : f.hint;
}

/** An empty header row. */
export function newHeader(id: string): HeaderRow {
  return { id, base: null, name: '', secret: false, value: '', slot: { op: 'none' } };
}
