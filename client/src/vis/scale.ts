/**
 * The shared value scale of the gauge kinds (T22-028; #165 reuses it): `niceMax`, the auto maximum
 * of a bar gauge, gauge or bullet.
 */
import type { Unit } from '../i18n/format';

/** The mantissas of a nice maximum, ascending. */
const NICE = [1, 2, 5] as const;

/**
 * The auto maximum (T22-028): 100 for `percent`, 1 for `percentunit`, otherwise the smallest
 * 1, 2 or 5 × 10^k that is at least 1.1 × the largest finite |value| or threshold step, and 1
 * when that is 0 (or nothing is finite).
 */
export function niceMax(values: Iterable<number>, steps: Iterable<number>, unit: Unit): number {
  if (unit.kind === 'percent') return 100;
  if (unit.kind === 'percentunit') return 1;
  let largest = 0;
  for (const v of values) if (Number.isFinite(v)) largest = Math.max(largest, Math.abs(v));
  for (const v of steps) if (Number.isFinite(v)) largest = Math.max(largest, Math.abs(v));
  const want = 1.1 * largest;
  if (!(want > 0)) return 1;
  // Start a decade below the estimate: floating log10 can land either side of a power of ten.
  let k = Math.floor(Math.log10(want)) - 1;
  for (;;) {
    for (const m of NICE) {
      // m × 10^k without the drift of repeated products (0.1 × 5 ≠ 0.5 exactly otherwise).
      const nice = k < 0 ? m / 10 ** -k : m * 10 ** k;
      if (nice >= want) return nice;
    }
    k += 1;
  }
}
