/** Severity and instance health (T16-005; #578 §3.1): the TS twin of `health.go`. */
import type { CoreRule, Health, InstanceState, Severity } from './types';

/** A severity's health. */
export function healthOf(_s: Severity): Health {
  return 'unknown';
}

/** An instance's health in the alert-set feed. */
export function instanceHealth(_s: InstanceState, _r: CoreRule): Health {
  return 'unknown';
}
