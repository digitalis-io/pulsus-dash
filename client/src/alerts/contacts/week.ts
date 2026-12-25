/**
 * A contact point's delivery record in words (#765 §4.3, ALR-060, ALR-068): the tries of the last
 * hour, the messages of the last 7 days, the latest failure and the mark they add up to.
 */
import type { components } from '../../api/gen/schema';
import { formatMoment } from '../../i18n/format';
import { kindLabel } from './kinds';
import { tc, type ContactsMessageId } from './t';
import { failedText, type Settings } from './testResult';

export type Week = components['schemas']['ContactPointWeek'];
export type Failure = components['schemas']['DeliveryFailure'];

/** The last hour: `failed` are failed tries and, `unsent` of them, messages not sent. */
export interface Hour {
  readonly delivered: number;
  readonly failed: number;
  readonly unsent?: number;
}

export type HealthMark =
  'lastFailed' | 'everyTry' | 'noneSent' | 'someTries' | 'someUnsent' | 'healthy' | 'unknown';

/** The first that applies; null when the hour could not be read and nothing is marked. */
export function healthMark(hour: Hour | null, marked: boolean): HealthMark | null {
  if (marked) return 'lastFailed';
  if (hour === null) return null;
  const unsent = hour.unsent ?? 0;
  if (hour.failed > unsent) return hour.delivered === 0 ? 'everyTry' : 'someTries';
  if (unsent > 0) return hour.delivered === 0 ? 'noneSent' : 'someUnsent';
  return hour.delivered > 0 ? 'healthy' : 'unknown';
}

/** `Last hour: 1 sent, 2 failed tries`, and the messages not sent when there are any. */
export function hourText(hour: Hour): string {
  const unsent = hour.unsent ?? 0;
  const n = hour.failed - unsent;
  const tries = n === 1 ? tc('contacts.health.try') : tc('contacts.health.tries', { n });
  const text = tc('contacts.health.hour', { ok: hour.delivered, tries });
  if (unsent === 0) return text;
  return `${text}, ${
    unsent === 1 ? tc('contacts.health.notSentOne') : tc('contacts.health.notSent', { n: unsent })
  }`;
}

/** `Last 7 d: 212 sent · 1 failed (Slack 429 at 08:02)`. */
export function weekText(week: Week, nowMs: number, tz: string): string {
  const v = { ok: week.sent, failed: week.failed };
  const text =
    week.since === undefined
      ? tc('contacts.week.counts', v)
      : tc('contacts.week.since', { ...v, when: formatMoment(week.since, nowMs, tz) });
  const last = week.lastFailure;
  if (week.failed === 0 || last === undefined) return text;
  const what = [kindLabel(last.kind), last.status].filter((x) => x !== undefined).join(' ');
  const when = formatMoment(last.at, nowMs, tz);
  return `${text} ${tc(week.failed === 1 ? 'contacts.week.one' : 'contacts.week.latest', { what, when })}`;
}

/** The reasons whose test text suits only a test just pressed, or that only a message has. */
const UNSENT: Readonly<Record<string, ContactsMessageId>> = {
  expired: 'contacts.week.expired',
  secrets_unavailable: 'contacts.week.secrets',
  redaction_unavailable: 'contacts.week.redaction',
  integration_disabled: 'contacts.week.disabled',
  subscription_gone: 'contacts.week.subscription',
};

/** Why the latest failed message failed, as something that is over. */
export function failureText(f: Failure, settings?: Settings): string {
  if (f.class === 'http_status' && f.status !== undefined) {
    const v = { kind: kindLabel(f.kind), status: f.status };
    if (f.status === 429) return tc('contacts.week.busy', v);
    if (f.status >= 500) return tc('contacts.week.broken', v);
  }
  const own = f.class === 'not_sent' ? UNSENT[f.reason ?? ''] : undefined;
  return own === undefined ? failedText(f, settings) : tc(own);
}

/**
 * The names a mark needs: the marked integrations' kinds, each once and in their order; none when
 * every enabled one is marked, as there is none to tell apart. null: none is marked. A disabled
 * integration never is.
 */
export function markedNames(
  integrations: readonly {
    readonly uid: string;
    readonly kind: string;
    readonly disabled: boolean;
  }[],
  lastFailed: readonly string[],
): string[] | null {
  const on = integrations.filter((i) => !i.disabled);
  const marked = on.filter((i) => lastFailed.includes(i.uid));
  if (marked.length === 0) return null;
  if (marked.length === on.length) return [];
  return [...new Set(marked.map((i) => i.kind))].map(kindLabel);
}
