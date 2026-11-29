/**
 * The shared value scale of the gauge kinds (T22-028; #165 reuses it): `niceMax`, the auto maximum
 * of a bar gauge, gauge or bullet.
 */
import type { Unit } from '../i18n/format';

/**
 * The auto maximum (T22-028): 100 for `percent`, 1 for `percentunit`, otherwise the smallest
 * 1, 2 or 5 × 10^k that is at least 1.1 × the largest finite |value| or threshold step, and 1
 * when that is 0.
 */
export function niceMax(
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  values: Iterable<number>,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  steps: Iterable<number>,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  unit: Unit,
): number {
  // Stub (tests first).
  return 1;
}
