// unit:prom-lists: finding names by words, histograms as one row, families.
import { describe, expect, it } from 'vitest';
import type { StartMetric } from '../../api/promBrowse';
import { metricsOf } from './metrics';
import { familyOf, findNames, marked } from './names';

const start = (name: string, type: StartMetric['type'], uses = 0, series = 3): StartMetric => ({
  name,
  type,
  help: '',
  unit: '',
  series,
  uses,
});
const names = (all: readonly { name: string }[], q: string) => findNames(all, q).map((x) => x.name);

describe('unit:prom-lists names', () => {
  const all = [
    { name: 'a_requests_total', about: 'Total calls.' },
    { name: 'requests_waiting', about: '' },
    { name: 'node_mem_free_bytes', about: 'Free memory.' },
    { name: 'x_latency', about: '' },
    { name: 'x_duration_seconds', about: 'How long a request took.' },
  ];
  it('finds every word, the best first', () => {
    expect(names(all, 'requests')).toEqual([
      'requests_waiting',
      'a_requests_total',
      // “How long a request took.”
      'x_duration_seconds',
    ]);
    expect(names(all, 'free NODE')).toEqual(['node_mem_free_bytes']);
    expect(names(all, 'free other')).toEqual([]);
    expect(names(all, '  ')).toHaveLength(5);
  });
  it('finds by the description, and by other words for the same', () => {
    expect(names(all, 'how long')).toEqual(['x_duration_seconds']);
    expect(names(all, 'latency')).toEqual(['x_latency', 'x_duration_seconds']);
    expect(names(all, 'memory')).toEqual(['node_mem_free_bytes']);
  });
  it('marks where the words are', () => {
    expect(marked('a_requests_total', 'req tot')).toEqual([
      { text: 'a_', hit: false },
      { text: 'req', hit: true },
      { text: 'uests_', hit: false },
      { text: 'tot', hit: true },
      { text: 'al', hit: false },
    ]);
    expect(marked('abc', '')).toEqual([{ text: 'abc', hit: false }]);
  });
  it('takes a key in 10,000 names in less than a frame', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => ({
      name: `service_${i}_requests_total`,
      about: 'How many requests there were.',
    }));
    findNames(many, 'requests');
    const t0 = performance.now();
    findNames(many, '77 req');
    // 16 ms in a browser; the machine of the tests may be busy.
    expect(performance.now() - t0).toBeLessThan(60);
  });
  it('the same family: the longest beginning, of two words or more', () => {
    const list = ['a_b_c_total', 'a_b_c_size', 'a_b_d', 'a_x', 'b'];
    expect(familyOf('a_b_c_total', list)).toEqual(['a_b_c_size']);
    expect(familyOf('a_b_d', list)).toEqual(['a_b_c_total', 'a_b_c_size']);
    expect(familyOf('a_x', list)).toEqual([]);
  });
});

describe('unit:prom-lists metrics', () => {
  const m = metricsOf([
    start('z_total', 'counter', 5),
    start('h_bucket', 'histogram', 3, 90),
    start('h_count', 'counter', 4, 9),
    start('h_sum', 'counter', 0, 9),
    start('n_count', 'counter'),
    start('s', 'summary'),
    start('odd', 'unknown'),
  ]);
  it('a histogram is one row under its base name', () => {
    expect(m.list.map((x) => x.name)).toEqual(['h', 'z_total', 'n_count', 'odd', 's']);
    expect(m.byName.get('h')).toMatchObject({
      type: 'histogram',
      uses: 7,
      series: 90,
      parts: ['h_bucket', 'h_count', 'h_sum'],
    });
    expect(m.listed('h_sum')?.name).toBe('h');
    expect(m.listed('n_count')?.name).toBe('n_count');
  });
  it('types, and names that nobody told of', () => {
    const types = ['h', 'h_bucket', 'h_count', 'n_count', 's', 'odd', 'new_total', 'new'];
    expect(types.map((t) => m.typeOf(t))).toEqual([
      'histogram',
      'histogram',
      'histogram',
      'counter',
      'summary',
      'unknown',
      'counter',
      'unknown',
    ]);
    expect([m.seriesOf('h_count'), m.seriesOf('h'), m.seriesOf('new')]).toEqual([9, 90, null]);
  });
});
