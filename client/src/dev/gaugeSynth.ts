/**
 * Bar gauge data builders (#415; T22 §4.7.11, VIZ-101, VIZ-102): disk usage in percent per host, for
 * the gallery, the tests and the `bargauge-disk` e2e transcript. Host `n` (1-based) is
 * `host-<nnnn>`; its value is a deterministic 12–78 % unless `hot` gives it its own.
 */
import type { Thresholds } from '../vis/thresholds';
import { instant, type InstantSpec } from './categorySynth';
import type { ExploreResult } from '../vis/autovis';

/** watch 80, failing 90 (VIZ-101's acceptance). */
export const DISK_THRESHOLDS: Thresholds = {
  direction: 'above',
  steps: [
    { value: 80, state: 'watch', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};

/** `host-0001` … */
export const hostName = (n: number): string => `host-${String(n).padStart(4, '0')}`;

/** The cool value of host `n`: 12–78 %, spread without a pattern the eye picks up. */
export function coolValue(n: number): number {
  return 12 + ((n * 37 + ((n * n) % 11) * 5) % 67);
}

/** `count` hosts' disk usage: `hot` sets a host's value by its number. */
export function diskSpecs(
  count: number,
  hot: Readonly<Record<number, number>> = {},
): InstantSpec[] {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return { labels: { host: hostName(n) }, value: hot[n] ?? coolValue(n) };
  });
}

/** The specs as an instant result. */
export function diskHosts(
  count: number,
  hot: Readonly<Record<number, number>> = {},
): ExploreResult {
  return instant(diskSpecs(count, hot));
}
