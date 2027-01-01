/** Severity and instance health (T16-005, T16-003; #578 §3.1): the TS twin of `health.go`. */
import { policyOf } from './step';
import type { CoreRule, Health, InstanceState, Severity } from './types';

/** A severity's health: SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch; else unknown. */
export function healthOf(s: Severity): Health {
  switch (s) {
    case 'SEV1':
      return 'failing';
    case 'SEV2':
    case 'SEV3':
      return 'degraded';
    case 'SEV4':
      return 'watch';
    default:
      return 'unknown';
  }
}

/**
 * An instance's health in the alert-set feed, first match: data missing is unknown, whatever the
 * state and whatever the rule tells of it; failing under an Error policy other than ok is unknown;
 * state nodata or error is unknown; firing is its severity's health; any other state is ok.
 */
export function instanceHealth(s: InstanceState, r: CoreRule): Health {
  if (s.data === 'noData') return 'unknown';
  if (s.data === 'error' && policyOf(r.error) !== 'ok') return 'unknown';
  switch (s.state) {
    case 'nodata':
    case 'error':
      return 'unknown';
    case 'firing':
      return healthOf(r.severity);
    default:
      return 'ok';
  }
}
