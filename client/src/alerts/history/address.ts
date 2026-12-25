/** Where an event's links lead (#792 §3.5). */
import type { AlertEvent, AlertEventRef } from '../../api/types';
import { contextSearchString, type SearchParamPair } from '../../state/contextSearch';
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

/** The history of these rules over a range of time expressions. */
export function historyOf(
  tenant: string,
  rules: readonly string[],
  range: { readonly from: string; readonly to: string },
): string {
  const rest = rules.map((r): SearchParamPair => ['rule', r]);
  return `/t/${tenant}/alerts/history${contextSearchString({ ...range, refresh: 'off' }, rest)}`;
}

/** A board's keys for an alert that is shown on one of its panels (#792 §4.4). */
export const PANEL_KEY = 'panel';
export const ALERT_KEY = 'alert';

/** The board that has a chart of the event, at its time, with the event marked on that panel. */
export function boardAt(
  tenant: string,
  board: string,
  panel: string,
  e: AlertEvent,
  now: number,
): string {
  const { rule, instance, at } = refOf(e);
  return `/t/${tenant}/board/${board}${contextSearchString(
    { ...eventWindow(e, now), refresh: 'off' },
    [
      [ALERT_KEY, `${rule}.${instance}.${String(at)}`],
      [PANEL_KEY, panel],
    ],
  )}`;
}

/** The event that a board's `alert` names; null for none. */
export function readAlertKey(value: string | undefined): AlertEventRef | null {
  const [, rule, instance, at] =
    /^([a-z0-9-]{1,40})\.([0-9a-f]{32})\.(\d{1,16})$/.exec(value ?? '') ?? [];
  return rule === undefined || instance === undefined ? null : { rule, instance, at: Number(at) };
}

/** The rule of an event; null for one that is deleted, which has no page. */
export function ruleOf(tenant: string, e: AlertEvent): string | null {
  return e.rule.deleted ? null : `/t/${tenant}/alerts/rules/${e.rule.uid}`;
}
