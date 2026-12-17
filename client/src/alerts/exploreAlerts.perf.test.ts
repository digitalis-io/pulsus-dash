/**
 * The Explore hash budget (#647 §4.4): `exploreHashes` of a 4 KB query in at most 0.2 ms, the
 * median of 21 after 50 to warm up. A `*.perf.test.ts`: the `perf` project runs it after the other
 * files, so none competes for the core it times.
 */
import { describe, expect, it } from 'vitest';
import { exploreHashes } from './exploreAlerts';

describe('exploreHashes budget', () => {
  it('a 4 KB query in at most 0.2 ms', () => {
    const text = `sum(rate(x{a="${'y'.repeat(4096 - 20)}"}[5m]))`;
    for (let i = 0; i < 50; i++) exploreHashes('promql', text);
    const times: number[] = [];
    for (let i = 0; i < 21; i++) {
      const t0 = performance.now();
      exploreHashes('promql', text);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[10] ?? NaN;
    console.info(`exploreHashes 4 KB: median ${median.toFixed(3)} ms (budget 0.2 ms)`);
    expect(exploreHashes('promql', text)).toHaveLength(4);
    expect(median).toBeLessThanOrEqual(0.2);
  });
});
