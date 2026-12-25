import { describe, expect, it } from 'vitest';
import { perStep } from './perStep';

describe('unit:per-step (#849): whether every window of a query grows with its step', () => {
  it.each([
    'rate(x_total[$__rate_interval])',
    'sum by (job) (rate(x_total{job="$job", path=~"/a[0-9]+"}[$__rate_interval]))',
    'sum(increase(x_total[${__interval}])) by (le, job)',
    'max_over_time(temperature{room="a"}[ $__interval ])',
    'histogram_quantile(0.99, sum by (le) (rate(d_bucket[$__rate_interval])))',
    'topk(5, rate(a[$__interval])) / on (job) group_left (x) rate(b[$__interval] offset 5m) > bool 1e3',
    'rate({__name__="x_total"}[$__interval])',
    'rate(x_total[$__interval]) # not temperature[5m]',
    '(rate(a[$__interval])\n) * 2',
    // The name in a comment, a string or another name isn't a call.
    'rate(irate[$__interval]) # irate(x[$__interval])',
    'quantile_over_time(0.9, x{note="irate("}[$__interval])',
    'sum(count_over_time(x[$__interval])) - sum(changes(y[$__interval]))',
  ])('yes: %s', (q) => {
    expect(perStep(q, 'promql')).toBe(true);
  });

  it.each([
    'temperature',
    'temperature{room="a"}',
    // The server may apply a rate to a counter: known only with its answer.
    'http_requests_total',
    'rate(x_total[5m])',
    'increase(x_total[$__range])',
    'rate(a[$__interval]) + rate(b[1m])',
    'rate(a[$__interval]) / temperature',
    'rate(a[$__interval]) > {__name__="limit"}',
    'max_over_time(rate(a[$__interval])[1h:$__interval])',
    // These read a sample or two of their window, or only its ends, however long it is.
    'irate(x_total[$__rate_interval])',
    'sum by (job) (irate(x_total{job="a"}[$__interval]))',
    'idelta(x[$__interval])',
    'delta(x[$__interval])',
    'last_over_time(x[$__interval])',
    'first_over_time(x[$__interval])',
    'predict_linear(x[$__interval], 3600)',
    'rate(a[$__interval]) + irate(b[$__interval])',
    // Not known here.
    'some_new_over_time(x[$__interval])',
    'rate(a[$window])',
    '$fn(a[$__interval])',
    'rate(a[$__interval]) > $limit',
    'x{note="[$__interval]"}',
    'vector(1)',
    '',
  ])('no, or in doubt: %s', (q) => {
    expect(perStep(q, 'promql')).toBe(false);
  });

  it.each([
    ['{app="a"} |= "x[5m]"', true],
    ['sum by (level) (count_over_time({app="$app"} | json | status >= 500 [$__interval]))', true],
    ['rate({app="a"} |~ `a[b]` [5m])', false],
    ['rate({app="a"}[$__interval]) / rate({app="a"}[1h])', false],
    ['rate({app="a"}[$window])', false],
    [
      'sum(quantile_over_time(0.9, {app="a"} | json | unwrap duration(took) [$__interval]) by (x))',
      true,
    ],
    ['last_over_time({app="a"} | json | unwrap took [$__interval])', false],
    ['first_over_time({app="a"} | unwrap took [$__interval]) by (x)', false],
  ])('LogQL (no window: the log volume, which counts per step): %s', (q, want) => {
    expect(perStep(q, 'logql')).toBe(want);
  });
});
