/**
 * Alerts that fired and have no data any more (T16-003): they are held for an hour, so wherever they show as firing it
 * is said that their data stopped, and since when; also when that goes for some of a rule's alerts only.
 */
import type { AlertRuleOverlay } from '../api/types';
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
