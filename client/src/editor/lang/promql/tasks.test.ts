/** `unit:prom-tasks`: what people want of a metric, by presses alone, and the text that each gives (T09 §4.9). */
import { describe, expect, it } from 'vitest';
import { add, by, is, metric, not, presser } from '../../../test/promPress';
import type { MadeMetric } from '../../../test/promFacts';
import type { Join, PromEdit } from './edit';

const L = { shop: ['a', 'b', 'c'], pod: ['web-1', 'web-2'], version: ['1', '2'] };
const M: Record<string, MadeMetric> = {
  requests_total: { type: 'counter', series: 40, labels: L },
  errors_total: { type: 'counter', series: 40, labels: L },
  memory_bytes: { type: 'gauge', series: 40, labels: L },
  limit_bytes: { type: 'gauge', series: 40, labels: L },
  started_seconds: { type: 'gauge', series: 40, labels: L },
  build: { type: 'gauge', series: 40, labels: L },
  latency_seconds: { type: 'histogram', series: 400, labels: L },
  pod_info: { type: 'gauge', series: 10, labels: { pod: L.pod, node: ['n1'] } },
};
const press = presser(M);
const set = (step: number, arg: Extract<PromEdit, { do: 'set' }>['arg']): PromEdit => ({
  do: 'set',
  step,
  arg,
});
const pattern = (
  how: 'contains' | 'starts' | 'ends' | 'matches' | 'has' | 'hasNot',
  text = '',
): PromEdit => ({
  do: 'pattern',
  label: 'pod',
  how,
  text,
  not: false,
});
const join = (name: string, more: Partial<Join> = {}): Join => ({
  metric: name,
  on: ['shop', 'pod', 'version'],
  dropped: [],
  left: 40,
  paired: 40,
  many: 'none',
  ...more,
});
const R = 'rate(requests_total[w])';
const m = metric('memory_bytes');
const r = metric('requests_total');
const h = metric('latency_seconds');

type Task = readonly [task: string, edits: readonly PromEdit[], text: string];
const run = (tasks: readonly Task[]) => {
  it.each(tasks)('%s', (_, edits, text) => {
    expect(press('', edits).text).toBe(text);
  });
};

describe('unit:prom-tasks part 3', () => {
  run([
    ['F2 what a thing sends', [is('shop', 'a')], '{shop="a"}'],
    ['N1 one value', [m, is('shop', 'a')], 'memory_bytes{shop="a"}'],
    ['N1 several values', [m, is('shop', 'a'), is('shop', 'b')], 'memory_bytes{shop=~"a|b"}'],
    ['N1 all but these', [m, not('shop', 'a'), not('shop', 'b')], 'memory_bytes{shop!~"a|b"}'],
    ['N3 has the label', [m, pattern('has')], 'memory_bytes{pod!=""}'],
    ['N3 hasn’t it', [m, pattern('hasNot')], 'memory_bytes{pod=""}'],
    ['S1 per second', [r], R],
    ['S1 how many in an hour', [r, add('increase')], 'increase(requests_total[1h])'],
    ['S3 highest of an hour', [m, add('max_over_time')], 'max_over_time(memory_bytes[1h])'],
    [
      'S3 percentile of an hour',
      [m, add('quantile_over_time')],
      'quantile_over_time(0.95, memory_bytes[1h])',
    ],
    ['S4 how fast it changes', [m, add('deriv')], 'deriv(memory_bytes[1h])'],
    [
      'S4 where it will be in 4 hours',
      [m, add('predict_linear')],
      'predict_linear(memory_bytes[1h], 14400)',
    ],
    ['S5 how often it restarted', [r, add('resets')], 'resets(requests_total[1h])'],
    ['S5 how often it changed', [m, add('changes')], 'changes(memory_bytes[1h])'],
    ['S6 how long ago', [metric('started_seconds'), add('time_since')], 'time() - started_seconds'],
    ['S7 is it missing', [r, add('absent')], 'absent(requests_total)'],
    ['S7 was it missing', [r, add('absent_over_time')], 'absent_over_time(requests_total[15m])'],
    ['P1 add up by labels', [r, by('shop'), by('pod')], `sum by (shop, pod) (${R})`],
    [
      'P4 percentile by a label',
      [h, by('shop')],
      'histogram_quantile(0.95, sum by (le, shop) (rate(latency_seconds_bucket[w])))',
    ],
    ['P5 percentile across series', [m, add('quantile')], 'quantile(0.95, memory_bytes)'],
    ['P5 spread across series', [m, add('stddev')], 'stddev(memory_bytes)'],
    ['P6 top 10', [m, add('topk')], 'topk(10, memory_bytes)'],
    [
      'P7 how many have which version',
      [metric('build'), by('version'), add('count')],
      'count by (version) (build)',
    ],
    ['C4 only where above', [m, add('gt', { numbers: ['5e9'] })], 'memory_bytes > 5e9'],
    [
      'C7 worst of an hour of something worked out',
      [r, by('shop'), add('max_over_time')],
      `max_over_time(sum by (shop) (${R})[1h:])`,
    ],
  ]);
});

describe('unit:prom-tasks part 4', () => {
  const info = join('pod_info', { on: ['pod'], many: 'left' });
  run([
    ['N2 contains', [m, pattern('contains', 'web')], 'memory_bytes{pod=~".*web.*"}'],
    ['N2 begins with', [m, pattern('starts', 'web-')], 'memory_bytes{pod=~"web-.*"}'],
    ['N2 ends with', [m, pattern('ends', '-1')], 'memory_bytes{pod=~".*-1"}'],
    ['N2 a pattern', [m, pattern('matches', 'web-[0-9]+')], 'memory_bytes{pod=~"web-[0-9]+"}'],
    ['S1 per minute', [r, set(0, { unit: 'minute' })], `${R} * 60`],
    ['S2 smoother', [r, set(0, { window: '5m' })], 'rate(requests_total[5m])'],
    [
      'P2 all labels but one',
      [m, by('shop'), set(0, { how: 'without', labels: ['pod'] })],
      'avg without (pod) (memory_bytes)',
    ],
    [
      'P4 average',
      [h, by('shop'), add('histogram_average')],
      'sum by (shop) (rate(latency_seconds_sum[w])) / sum by (shop) (rate(latency_seconds_count[w]))',
    ],
    [
      'P4 share under a limit',
      [h, add('histogram_share', { text: '0.25' })],
      'sum(rate(latency_seconds_bucket{le="0.25"}[w])) / sum(rate(latency_seconds_count[w]))',
    ],
    [
      'P6 top 3 of each',
      [m, add('topk', { numbers: ['3'], labels: ['shop'] })],
      'topk by (shop) (3, memory_bytes)',
    ],
    [
      'P7 how many have each value',
      [m, add('count_values', { text: 'v' })],
      'count_values("v", memory_bytes)',
    ],
    [
      'C1 percent of two metrics',
      [
        metric('errors_total'),
        add('share_of', { metric: 'requests_total' }, join('requests_total')),
      ],
      `rate(errors_total[w]) / ${R} * 100`,
    ],
    [
      'C1 difference',
      [
        metric('limit_bytes'),
        add('minus_metric', { metric: 'memory_bytes' }, join('memory_bytes')),
      ],
      'limit_bytes - memory_bytes',
    ],
    [
      'C2 a label from another metric',
      [r, add('label_from', { labels: ['node'] }, info), by('node')],
      `sum by (node) (${R} * on (pod) group_left (node) group by (pod, node) (pod_info))`,
    ],
    [
      'C3 change since yesterday in %',
      [m, add('change')],
      '(memory_bytes / memory_bytes offset 1d - 1) * 100',
    ],
    ['C4 as 0 or 1', [m, add('gt', { numbers: ['5'], bool: true })], 'memory_bytes > bool 5'],
    [
      'C5 only where the other is there',
      [m, add('and', { metric: 'pod_info' }, info)],
      'memory_bytes and on (pod) pod_info',
    ],
    [
      'C5 only where it isn’t',
      [m, add('unless', { metric: 'pod_info' }, { ...info, paired: 30 })],
      'memory_bytes unless on (pod) pod_info',
    ],
    [
      'C5 else the other',
      [m, add('or', { metric: 'limit_bytes' }, join('limit_bytes'))],
      'memory_bytes or limit_bytes',
    ],
    [
      'C6 against a limit that is a metric',
      [
        m,
        add(
          'above_metric',
          { metric: 'limit_bytes' },
          join('limit_bytes', { on: ['pod'], many: 'left' }),
        ),
      ],
      'memory_bytes > on (pod) group_left () limit_bytes',
    ],
    [
      'C7 looked at each minute',
      [r, by('shop'), add('max_over_time'), set(2, { step: '1m' })],
      `max_over_time(sum by (shop) (${R})[1h:1m])`,
    ],
    ['C8 at the end of the range', [m, add('at')], 'memory_bytes @ end()'],
  ]);
});
