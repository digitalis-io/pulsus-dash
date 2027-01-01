/**
 * Alerts that fired and have no data any more (T16-003): they are held for an hour, so wherever they show as firing it
 * is said that their data stopped, and since when; also when that goes for some of a rule's alerts only. After the hour they are over
 * here, and what they opened outside isn't: the rule says so for as long as that is known.
 */
import type { AlertRuleListItem, AlertRuleOverlay } from '../api/types';
import { formatMoment } from '../i18n/format';
import { ta } from './t';

export type DataStopped = NonNullable<AlertRuleOverlay['dataStopped']>;

/** "data stopped since 14:05", or "data of 1 in 3 stopped since 14:05". `alerts` are those that fire or failed. */
export function stoppedText(s: DataStopped, alerts: number, nowMs: number, tz: string): string {
  const since = formatMoment(s.since, nowMs, tz);
  return s.count >= alerts
    ? ta('alerts.dataStopped.all', { since })
    : ta('alerts.dataStopped.some', { n: s.count, of: alerts, since });
}

export type OpenOutside = NonNullable<AlertRuleListItem['openOutside']>;

const STOPPED = {
  one: ['alerts.outside.stopped', 'alerts.outside.stoppedSince'],
  more: ['alerts.outside.stoppedMore', 'alerts.outside.stoppedMoreSince'],
} as const;

/** "Data stopped at 13:20. The incident at PagerDuty stays open until it is fine again or somebody closes it." */
export function outsideText(o: OpenOutside, nowMs: number, tz: string): string {
  const many = o.count > 1;
  const [plain, timed] = STOPPED[many ? 'more' : 'one'];
  const n = o.count;
  const stopped =
    o.since === undefined
      ? ta(plain, { n })
      : ta(timed, { n, since: formatMoment(o.since, nowMs, tz) });
  const at = o.at.map((k) => ta(`alerts.outside.${k}`)).join(', ');
  const open = many
    ? 'alerts.outside.openMore'
    : o.at.length > 1
      ? 'alerts.outside.open'
      : o.at[0] === 'jira'
        ? 'alerts.outside.ticket'
        : 'alerts.outside.incident';
  return `${stopped} ${ta(open, { at })}`;
}
