// unit:prom-lists: finding names by words, histograms as one row, families.
import { describe, expect, it } from 'vitest';
import type { ListedName } from '../../api/lists';
import type { MetricKind } from '../metricKind';
import { pickMetrics } from './lists';
import { metricOf, metricsOf } from './metrics';
import { cutsOf, familyOf, findNames, marked } from './names';

const entry = (name: string, type: MetricKind, more: Partial<ListedName> = {}): ListedName => ({
  ...{ name, type, uses: 0, checked: true, many: false, series: { n: 3, is: 'exact' } },
  ...more,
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

describe('unit:prom-lists a histogram whose parts nobody has told', () => {
  it('is found by the full name of each', () => {
    const far = [entry('far_seconds', 'histogram')];
    expect(pickMetrics(far, 'far_seconds_bucket').map((m) => m.name)).toEqual([
      'far_seconds_bucket',
    ]);
    expect(pickMetrics(far, 'far_seconds_sum')).toMatchObject([{ type: 'counter', series: null }]);
    expect(pickMetrics(far, 'far seconds').map((m) => m.name)).toEqual(['far_seconds']);
  });
});

describe('unit:prom-lists metrics', () => {
  const parts = ['h_bucket', 'h_count', 'h_sum'];
  const all = [
    entry('h', 'histogram', { parts, series: { n: 90, is: 'exact' } }),
    entry('n_count', 'counter'),
    entry('s', 'summary'),
    entry('odd', 'unknown'),
  ];
  const m = metricsOf(new Map(all.map((x) => [x.name, metricOf(x)])));
  it('a histogram is one row under its base name, a part of it when that is looked for', () => {
    expect(m.listed('h_sum')?.name).toBe('h');
    expect(m.listed('n_count')?.name).toBe('n_count');
    const found = (words: string) => pickMetrics(all, words).map((x) => [x.name, x.type, x.series]);
    expect(found('h')).toEqual([['h', 'histogram', 90]]);
    expect(found('sum')).toEqual([['h_sum', 'counter', null]]);
    expect(pickMetrics(all, '')).toHaveLength(4);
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
    expect([m.seriesOf('h_count'), m.seriesOf('h_bucket'), m.seriesOf('new')]).toEqual([
      null,
      90,
      null,
    ]);
  });
});

describe('unit:prom-lists cuts', () => {
  const cut = (all: readonly string[], room = 22) => {
    const at = cutsOf(all, room);
    return all.map((n) => n.slice(at.get(n) ?? 0));
  };

  it('a name that fits has no second part, a long one begins it at a word', () => {
    expect([...cutsOf(['up', 'http_requests_total'], 22)]).toEqual([]);
    expect(cut(['kube_pod_container_status_restarts_total'])).toEqual(['restarts_total']);
  });

  it('two that differ in the middle keep what tells them apart', () => {
    expect(
      cut([
        'container_network_receive_bytes_total',
        'container_network_transmit_bytes_total',
        'container_network_receive_errors_total',
      ]),
    ).toEqual(['receive_bytes_total', 'transmit_bytes_total', 'errors_total']);
  });

  it('a part too long for the room begins with what differs', () => {
    const [a, b] = cut([
      'workload_running_first_aaaaaaaaaaaaaaaaa_bytes_total',
      'workload_running_other_aaaaaaaaaaaaaaaaa_bytes_total',
    ]);
    expect(a).toMatch(/^first_/);
    expect(b).toMatch(/^other_/);
  });

  it('one word without an end of its own is cut before its last letters', () => {
    expect(cut(['abcdefghijklmnopqrstuvwxyz'])).toEqual(['stuvwxyz']);
  });
});
