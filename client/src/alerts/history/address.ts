/** Where an event's links lead (#792 §3.5). */
import type { AlertEvent, AlertEventRef } from '../../api/types';
import { printTimeExpr } from '../../state/timeExpr';

const MIN = 60_000;

/**
 * The range that shows an event with room on both sides: a quarter of its length, 10 min to 24 h, in
 * whole minutes. It ends `now` while the event runs, and never after now.
 */
export function eventWindow(
  e: Pick<AlertEvent, 'start' | 'end'>,
  now: number,
): { readonly from: string; readonly to: string } {
  const end = e.end ?? now;
  const room = Math.min(Math.max((end - e.start) / 4, 10 * MIN), 24 * 60 * MIN);
  const at = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });
  const to = Math.ceil((end + room) / MIN) * MIN;
  return {
    from: at(Math.floor((e.start - room) / MIN) * MIN),
    to: e.end === undefined || to >= now ? 'now' : at(to),
  };
}

/** What names an event. */
export const refOf = (e: AlertEvent): AlertEventRef => ({
  rule: e.rule.uid,
  instance: e.instance,
  at: e.at,
});

/** An event's page. It carries no range: the page takes one from the event. */
export function eventPath(tenant: string, e: AlertEventRef): string {
  return `/t/${tenant}/alerts/history/${e.rule}/${e.instance}/${String(e.at)}`;
}

/** The link that Share copies: ids and a time, from wherever it is shared (#792 §4.6). */
export const eventUrl = (tenant: string, e: AlertEvent): string =>
  window.location.origin + eventPath(tenant, refOf(e));

/** The event that a page's path names; null for one that names none. */
export function readEventPath(
  p: Readonly<Record<string, string | undefined>>,
): AlertEventRef | null {
  const { rule = '', instance = '', at = '' } = p;
  return rule !== '' && instance !== '' && /^\d{1,16}$/.test(at)
    ? { rule, instance, at: Number(at) }
    : null;
}

/** The rule of an event; null for one that is deleted, which has no page. */
export function ruleOf(tenant: string, e: AlertEvent): string | null {
  return e.rule.deleted ? null : `/t/${tenant}/alerts/rules/${e.rule.uid}`;
}
