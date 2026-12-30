/** `bench:prom-browse`: a key in the search over 10,000 metrics is worked out within a frame. */
import { describe, expect, it } from 'vitest';
import type { StartMetric } from '../../api/promBrowse';
import { metricsList } from './lists';
import { metricsOf } from './metrics';

const PARTS = ['total', 'bytes', 'seconds', 'count', 'ratio'];
const START = Array.from({ length: 10_000 }, (_, i): StartMetric => ({
  name: `source${i % 40}_part_${i}_${PARTS[i % PARTS.length] ?? ''}`,
  type: i % 5 === 0 ? 'counter' : 'gauge',
  help: `What part ${i} of source ${i % 40} did lately`,
  unit: '',
  series: i % 700,
  uses: i % 90,
}));

describe('bench:prom-browse', () => {
  it('10,000 names, a key in the search: 16 ms', () => {
    const metrics = metricsOf(START);
    const list = (words: string) =>
      metricsList({ metrics, words, named: [], under: null, need: null });
    list('p');
    for (const words of ['s', 'part 77', 'source3 bytes', 'lately']) {
      let least = Infinity;
      for (let k = 0; k < 15; k++) {
        const start = performance.now();
        expect(list(words).good.length).toBeGreaterThan(0);
        least = Math.min(least, performance.now() - start);
      }
      expect(least, words).toBeLessThan(16);
    }
  });
});
