/**
 * A test send's answer in plain words (#763 §4.6, ALR-061): what happened and what to do, with the
 * status, the content kind and the length on a Details line. Never an enum's name.
 */
import type { components } from '../../api/gen/schema';
import { isApiError } from '../../api/types';
import { kindLabel, kindOf } from './kinds';
import { tc, type ContactsMessageId } from './t';

export type TestResult = components['schemas']['ContactPointTestResult'];

export interface TestText {
  readonly tone: 'ok' | 'failed' | 'unknown';
  readonly text: string;
  readonly details: string | null;
}

/** The texts a kind has before the general ones, by status. */
const PER_KIND: Readonly<Record<string, Readonly<Record<number, ContactsMessageId>>>> = {
  pagerduty: { 202: 'contacts.test.pagerdutyOpened', 400: 'contacts.test.pagerdutyKey' },
  incidentio: { 202: 'contacts.test.incidentioAccepted', 402: 'contacts.test.incidentioCredits' },
  jira: {
    201: 'contacts.test.jiraWorks',
    204: 'contacts.test.jiraWorks',
    401: 'contacts.test.jiraSignIn',
    403: 'contacts.test.jiraDenied',
  },
  teams: { 202: 'contacts.test.teamsAccepted' },
};

function httpText(kind: string, status: number): string {
  const v = { kind: kindLabel(kind), status };
  const own = PER_KIND[kind]?.[status];
  if (own !== undefined) return tc(own, v);
  if (status === 401 || status === 403) return tc('contacts.test.credential', v);
  if (status === 404 || status === 410) return tc('contacts.test.gone', v);
  if (status === 429) return tc('contacts.test.busy', v);
  if (status >= 300 && status < 400) return tc('contacts.test.redirect', v);
  if (status >= 500) return tc('contacts.test.broken', v);
  return tc('contacts.test.refused', v);
}

function smtpText(status: number | undefined): string {
  if (status === undefined) return tc('contacts.test.smtpPlain');
  return status === 535 ? tc('contacts.test.smtpSignIn') : tc('contacts.test.smtp', { status });
}

/** The classes whose text needs no value. */
const CLASS: Readonly<Record<string, ContactsMessageId>> = {
  oauth2_token: 'contacts.test.token',
  body_too_large: 'contacts.test.tooLarge',
  canceled: 'contacts.test.canceled',
  timeout: 'contacts.test.timeout',
  dns: 'contacts.test.dns',
  connect_refused: 'contacts.test.connect',
  connection_reset: 'contacts.test.reset',
  tls: 'contacts.test.tls',
  internal: 'contacts.test.internal',
  unknown: 'contacts.test.unknown',
};

const NOT_SENT: Readonly<Record<string, ContactsMessageId>> = {
  contact_point_deleted: 'contacts.test.notSent.contact_point_deleted',
  integration_removed: 'contacts.test.notSent.integration_removed',
  integration_disabled: 'contacts.test.notSent.integration_disabled',
  kind_unsupported: 'contacts.test.notSent.kind_unsupported',
  settings_invalid: 'contacts.test.notSent.settings_invalid',
  secret_unusable: 'contacts.test.notSent.secret_unusable',
  redaction_failed: 'contacts.test.notSent.redaction_failed',
  outcome_unknown: 'contacts.test.unknown',
  expired: 'contacts.test.notSent.expired',
  internal: 'contacts.test.notSent.internal',
};

/** What the egress policy refused (#767); class `internal`. */
const EGRESS: ReadonlyMap<string, ContactsMessageId> = new Map([
  ['egress_address', 'contacts.test.egressAddress'],
  ['egress_host', 'contacts.test.egressHost'],
  ['egress_scheme', 'contacts.test.egressScheme'],
  ['egress_mode', 'contacts.test.egressMode'],
]);

/** What `failedText` reads: of a test's answer, or of a message's latest failure (#765). */
export interface Failed {
  readonly kind: string;
  readonly class?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly field?: string;
}

/** The integration's settings, as far as they are known: they say whose a refused priority is. */
export type Settings = Readonly<Record<string, unknown>>;

/** The fields that the integration fills itself, which only the project's own screen can refuse. */
const ON_SCREEN = new Set(['labels', 'description', 'summary']);

/** Why there is no ticket, or an open one (#757); null for any other reason. */
function ticketText(r: Failed, settings?: Settings): string | null {
  const v = { kind: kindLabel(r.kind), field: r.field ?? '' };
  if (r.reason === 'ticket_not_closed') return tc('contacts.test.ticketNotClosed', v);
  if (r.reason !== 'ticket_field') return null;
  if (ON_SCREEN.has(v.field)) return tc('contacts.test.ticketScreen', v);
  return v.field === 'priority' && settings?.['priority'] !== 'none'
    ? tc('contacts.test.ticketPriority')
    : tc('contacts.test.ticketField', v);
}

/** Whether a refused field is one that the user adds under Advanced, Extra fields (#757). */
export function belongsToExtras(r: Failed, settings?: Settings): boolean {
  const { field = '' } = r;
  return (
    r.reason === 'ticket_field' &&
    !ON_SCREEN.has(field) &&
    !['project', 'issuetype'].includes(field) &&
    (field !== 'priority' || settings?.['priority'] === 'none')
  );
}

export function failedText(r: Failed, settings?: Settings): string {
  const ticket = ticketText(r, settings);
  if (ticket !== null) return ticket;
  if (r.class === 'http_status' && r.status !== undefined) return httpText(r.kind, r.status);
  if (r.class === 'smtp_reply') return smtpText(r.status);
  if (r.class === 'not_sent') {
    return tc(NOT_SENT[r.reason ?? ''] ?? 'contacts.test.notSent.internal');
  }
  const refused = r.class === 'internal' ? EGRESS.get(r.reason ?? '') : undefined;
  if (refused !== undefined) {
    const own = r.reason === 'egress_address' || r.reason === 'egress_host';
    return r.kind === 'webhook' && own
      ? tc('contacts.test.egressToken', { text: tc(refused) })
      : tc(refused);
  }
  return tc(CLASS[r.class ?? ''] ?? 'contacts.test.unknown');
}

const CONTENT: Readonly<Record<string, ContactsMessageId>> = {
  json: 'contacts.test.contentKind.json',
  text: 'contacts.test.contentKind.text',
  html: 'contacts.test.contentKind.html',
  xml: 'contacts.test.contentKind.xml',
  other: 'contacts.test.contentKind.other',
  none: 'contacts.test.contentKind.none',
};

/** The failures after which a test's request may have done its work all the same. */
const UNSURE = new Set(['timeout', 'connection_reset', 'canceled', 'unknown', 'body_too_large']);

/** A test's failure, and what it left behind at a kind that makes tickets (#757). */
function leftOpen(r: TestResult, text: string): string {
  if (kindOf(r.kind)?.tickets !== true) return text;
  const v = { text, kind: kindLabel(r.kind) };
  if (r.reason === 'ticket_not_closed' || r.reason === 'ticket_open') {
    return tc('contacts.test.ticketOpen', v);
  }
  const unsure =
    r.outcome === 'pending' ||
    UNSURE.has(r.class ?? '') ||
    (r.class === 'http_status' && ((r.status ?? 0) >= 500 || r.status === 408));
  return unsure ? tc('contacts.test.ticketMaybe', v) : text;
}

function detailsOf(r: TestResult): string | null {
  const content = r.contentKind === undefined ? undefined : CONTENT[r.contentKind];
  const parts = [
    ...(r.status === undefined ? [] : [tc('contacts.test.detailStatus', { status: r.status })]),
    ...(content === undefined ? [] : [tc('contacts.test.detailKind', { kind: tc(content) })]),
    ...(r.responseLength === undefined
      ? []
      : [tc('contacts.test.detailLength', { n: r.responseLength })]),
  ];
  return parts.length === 0 ? null : parts.join(', ');
}

export function resultText(r: TestResult, timeoutSeconds: number, settings?: Settings): TestText {
  const details = detailsOf(r);
  switch (r.outcome) {
    case 'success': {
      const own = PER_KIND[r.kind]?.[r.status ?? 0];
      const v = { kind: kindLabel(r.kind), status: r.status ?? '', ms: r.latencyMs ?? 0 };
      const text =
        own ?? (r.status === undefined ? 'contacts.test.sentPlain' : 'contacts.test.sent');
      return { tone: 'ok', text: tc(text, v), details };
    }
    case 'pending':
      return {
        tone: 'unknown',
        text: leftOpen(r, tc('contacts.test.pending', { s: timeoutSeconds })),
        details,
      };
    default: {
      const text = failedText(r, settings);
      return {
        tone: r.class === 'unknown' || r.reason === 'outcome_unknown' ? 'unknown' : 'failed',
        text: leftOpen(r, text),
        details,
      };
    }
  }
}

const REFUSED: Readonly<Record<string, ContactsMessageId>> = {
  test_running: 'contacts.test.running',
  integration_disabled: 'contacts.test.enableIt',
  delivery_disabled: 'contacts.test.deliveryOff',
  test_timeout: 'contacts.test.notStarted',
  secret_store_unconfigured: 'contacts.error.noKek',
};

/** A test request that got no test result. */
export function refusedText(e: unknown): TestText {
  const reason = isApiError(e) ? e.detail.hint?.['reason'] : undefined;
  const known = typeof reason === 'string' ? REFUSED[reason] : undefined;
  const failed = (text: string): TestText => ({ tone: 'failed', text, details: null });
  if (known !== undefined) return failed(tc(known));
  if (isApiError(e, 'network')) {
    return { tone: 'unknown', text: tc('contacts.test.lost'), details: null };
  }
  if (isApiError(e, 'invalid')) return failed(tc('contacts.test.invalid'));
  if (isApiError(e, 'internal')) return failed(tc('contacts.test.notSent.secret_unusable'));
  if (isApiError(e, 'notFound')) return failed(tc('contacts.test.notSent.integration_removed'));
  return failed(
    tc('contacts.test.failed', { message: e instanceof Error ? e.message : String(e) }),
  );
}
