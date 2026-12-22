/** Where an event's links lead (#792 §3.5). Its own page comes with part 2; until then, its rule. */
import type { AlertEvent } from '../../api/types';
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

/** The rule of an event; null for one that is deleted, which has no page. */
export function ruleOf(tenant: string, e: AlertEvent): string | null {
  return e.rule.deleted ? null : `/t/${tenant}/alerts/rules/${e.rule.uid}`;
}
