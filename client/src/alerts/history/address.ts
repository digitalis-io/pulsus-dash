/** Where an event's links lead (#792 §3.5). */
import type { AlertEvent } from '../../api/types';

export function eventWindow(
  _e: Pick<AlertEvent, 'start' | 'end'>,
  _now: number,
): { readonly from: string; readonly to: string } {
  return { from: '', to: '' };
}

export function ruleOf(_tenant: string, _e: AlertEvent): string | null {
  return '';
}
