/** `unit:applied-steps`: how the functions of a query are listed, each once, with everything that it is changed by. */
import { describe, expect, it } from 'vitest';
import type { MetricKind } from '../../editor/lang/promql/edit';
import { long } from '../../test/promPress';
import { reading } from './asked';
import { takenOut, viewOf, type Row } from './view';

const typeOf = (name: string): MetricKind =>
  name.startsWith('h_') ? 'histogram' : name.endsWith('_total') ? 'counter' : 'gauge';
const view = (text: string): readonly Row[] => viewOf(reading(long(text)), typeOf);
/** `side fn(step +twins) unit`. */
const lines = (text: string) =>
  view(text).map((r) =>
    [
      ...r.sides,
      `${r.fn ?? '?'}(${[r.step.index, ...r.twins].join('+')})`,
      ...(r.unit === undefined ? [] : [r.unit]),
      ...(r.isWhole ? ['whole'] : []),
    ].join(' '),
  );

const A = 'rate(a_total[w])';
const LENT = 'group by (p, q, n) (b_info)';

describe('unit:applied-steps the rows', () => {
  it.each<readonly [string, readonly string[]]>([
    [`sum by (y) (${A})`, ['rate(0) second', 'sum(1)']],
    ['topk by (y) (3, g)', ['topk(0)']],
    // The factor is the unit of the rate, wherever it stands.
    [`sum(${A} * 60)`, ['rate(0) minute', 'sum(2)']],
    [`sum(${A}) * 3600`, ['rate(0) hour', 'sum(1)']],
    ['g * 60', ['times(0)']],
    // One of two rates each: no unit of either alone.
    [
      `(${A} + rate(b_total[w])) * 60`,
      ['left rate(0)', 'right rate(1)', 'plus_metric(2)', 'times(3)'],
    ],
    // A label of another metric is one row.
    [`${A} * on (p, q) group_left (n) ${LENT}`, ['rate(0) second', 'label_from(2) whole']],
    [`${LENT} * on (p, q) group_right (n) ${A}`, ['rate(1) second', 'label_from(2) whole']],
    ['g * on (p) group_left (n) b_info', ['label_from(0) whole']],
    [
      'g * on (p) group_left (n) max by (p, n) (max_over_time(b_info[1h]))',
      ['right max_over_time(0)', 'right max(1)', 'times_metric(2)'],
    ],
    // As people write it, for a metric that is 1 by its name.
    [
      `${A} * on (p, q) group_left (n) max by (p, q, n) (b_info)`,
      ['rate(0) second', 'label_from(2) whole'],
    ],
    // Any other one multiplies: that is more than a label.
    ['g * on (p) group_left (n) max by (p, n) (k)', ['right max(0)', 'times_metric(1)']],
    ['g * on (p) group_left (n) k', ['times_metric(0)']],
    ['g * on (p) group_left (n) group by (p, n) (k)', ['label_from(1) whole']],
    ['g > on (p) group_left () k', ['above_metric(0)']],
    // Each copy once, though a side is compared twice.
    [
      '(sum(rate(h_sum[w])) / sum(rate(h_count[w])) / (sum(rate(h_sum[w] offset 1d)) / sum(rate(h_count[w] offset 1d))) - 1) * 100',
      ['rate(0+2+9+6)', 'sum(1+3+10+7)', 'histogram_average(4+11) whole', 'change(5+8) whole'],
    ],
    [
      `${A} / rate(b_total[w]) * 100`,
      ['left rate(0) second', 'right rate(1) second', 'share_of(2) whole'],
    ],
    ['g / k', ['divide_by(0)']],
    // What it is compared with is itself, so what is changed in one is changed in both.
    ['(g / g offset 1d - 1) * 100', ['change(0) whole']],
    [
      `(sum by (y) (${A}) / sum by (y) (rate(a_total[w] offset 1d)) - 1) * 100 > 5`,
      ['rate(0+3) second', 'sum(1+4)', 'change(2) whole', 'gt(8)'],
    ],
    [
      '((g - k) / (g offset 1d - k offset 1d) - 1) * 100',
      ['minus_metric(0+3)', 'change(1+2) whole'],
    ],
    // Not the same on both sides: each as it stands.
    [
      '(g{y="u"} / g offset 1d - 1) * 100',
      ['right offset(0)', 'divide_by(1)', 'minus(2)', 'times(3)'],
    ],
    [
      'sum by (y) (rate(h_sum[w])) / sum by (y) (rate(h_count[w]))',
      ['rate(0+2)', 'sum(1+3)', 'histogram_average(4) whole'],
    ],
    [
      'topk(3, sum(rate(h_bucket{x="a",le="0.5"}[5m])) / sum(rate(h_count{x="a"}[5m])))',
      ['rate(0+2)', 'sum(1+3)', 'histogram_share(4) whole', 'topk(5)'],
    ],
    // Another share of the same histogram.
    [
      'sum(rate(h_count{x="a"}[5m])) / sum(rate(h_count[5m]))',
      [
        'left rate(0) second',
        'left sum(1)',
        'right rate(2) second',
        'right sum(3)',
        'divide_by(4)',
      ],
    ],
    [
      'sum(rate(a_sum[5m])) / sum(rate(a_count[5m]))',
      [
        'left rate(0) second',
        'left sum(1)',
        'right rate(2) second',
        'right sum(3)',
        'divide_by(4)',
      ],
    ],
    ['abs(-g)', ['?(0)', 'abs(1)']],
  ])('%s', (text, want) => {
    expect(lines(text)).toEqual(want);
  });
  it('knows the limit of a share', () => {
    const [, , share] = view('sum(rate(h_bucket{le="0.5"}[w])) / sum(rate(h_count[w]))');
    expect(share?.limit).toBe('0.5');
  });
});

describe('unit:applied-steps taken out', () => {
  const out = (text: string, fn: string) => {
    const r = reading(long(text));
    const row = viewOf(r, typeOf).find((x) => x.fn === fn);
    if (row === undefined) throw new Error(`no ${fn}`);
    return takenOut(r, row);
  };
  it.each<readonly [string, string, readonly object[]]>([
    ['sum(g)', 'sum', [{ do: 'drop', step: 0 }]],
    ['(g / g offset 1d - 1) * 100', 'change', [3, 2, 1].map((step) => ({ do: 'drop', step }))],
    // A share that is compared goes from both sides.
    [
      '((g / k * 100) / (g offset 1d / k offset 1d * 100) - 1) * 100',
      'share_of',
      [5, 4, 1, 0].map((step) => ({ do: 'drop', step })),
    ],
    [`${A} / rate(b_total[w]) * 100`, 'share_of', [3, 2].map((step) => ({ do: 'drop', step }))],
    [
      `sum by (y, n) (${A} * on (p, q) group_left (n) ${LENT})`,
      'label_from',
      [
        { do: 'group', label: 'n', on: false },
        { do: 'drop', step: 2 },
      ],
    ],
    [
      'sum(rate(h_sum[w])) / sum(rate(h_count[w]))',
      'histogram_average',
      [{ do: 'add', fn: 'histogram_quantile' }],
    ],
    [
      'sum(rate(h_sum[w])) / sum(rate(h_count[w]))',
      'rate',
      [2, 0].map((step) => ({ do: 'drop', step })),
    ],
  ])('%s without %s', (text, fn, want) => {
    expect(out(text, fn)).toEqual(want);
  });
});
