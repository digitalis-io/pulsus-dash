import { describe, expect, it } from 'vitest';
import type { RulePreview } from '../api/types';
import { readProm } from '../editor/lang/promql/read';
import { emptyDraft } from './draft';
import {
  countDraft,
  everyOf,
  lengthened,
  shortWindow,
  windowMs,
  windowsOf,
  type ShortWindow,
} from './shortWindows';

const S = 1_000;
const MIN = 60 * S;
const CPU = 'sum(rate(process_cpu_seconds_total{job="a"}[1m])) by (namespace)';
const answer = (...values: number[]): RulePreview =>
  ({ series: values.map((v) => ({ values: Float64Array.of(v) })) }) as unknown as RulePreview;
const short = (text: string, everyMs: number): ShortWindow[] =>
  windowsOf('A', readProm(text)).flatMap((w) => shortWindow(w, everyMs) ?? []);

describe('windows that are too short for their data', () => {
  it('reads a window', () => {
    expect(['1m', '90s', '1m30s', '500ms', '1h'].map(windowMs)).toEqual([
      MIN,
      90 * S,
      90 * S,
      500,
      60 * MIN,
    ]);
    expect(['$__rate_interval', '$w', '', '0s', '5'].map(windowMs)).toEqual(Array(5).fill(null));
  });

  it('finds those whose function needs more than one sample', () => {
    expect(windowsOf('A', readProm(CPU))).toMatchObject([
      {
        ref: 'A',
        metric: 'process_cpu_seconds_total',
        of: 'process_cpu_seconds_total{job="a"}',
        text: '1m',
        ms: MIN,
      },
    ]);
    for (const text of [
      'max_over_time(x[1m])',
      'rate(x[$__rate_interval])',
      'rate(x[$w])',
      'rate(x[1h])',
      'max_over_time(rate(x[$__rate_interval])[5m:1m])',
      'x',
      'rate(x[1m',
      '',
    ])
      expect(windowsOf('A', readProm(text)), text).toEqual([]);
  });

  it('knows how often data arrives by the samples of ten minutes', () => {
    expect([20, 19, 21, 40, 10, 1].map((n) => everyOf(answer(n)))).toEqual(
      [30, 30, 30, 15, 60, 600].map((s) => s * S),
    );
    expect(everyOf(answer())).toBeNull();
    expect(everyOf(answer(NaN))).toBeNull();
    expect(everyOf(answer(0))).toBeNull();
  });

  it('asks for four samples, or the next window that people write', () => {
    expect(short(CPU, 30 * S)).toMatchObject([{ samples: 2, better: '5m' }]);
    expect(short(CPU, 60 * S)).toMatchObject([{ samples: 1, better: '5m' }]);
    expect(short(CPU, 120 * S)).toMatchObject([{ samples: 0, better: '10m' }]);
    expect(short(CPU, 15 * S)).toEqual([]);
    expect(short(CPU.replace('[1m]', '[2m]'), 30 * S)).toEqual([]);
  });

  it('changes the windows alone, and not a query that has changed since', () => {
    const two = 'rate(a[1m]) / rate(b{x="[1m]"}[1m] offset 1m)';
    const s = short(two, 30 * S);
    expect(s).toHaveLength(2);
    expect(lengthened({ ref: 'A', kind: 'query', text: two }, s)).toBe(
      'rate(a[5m]) / rate(b{x="[1m]"}[5m] offset 1m)',
    );
    expect(lengthened({ ref: 'A', kind: 'query', text: `sum(${two})` }, s)).toBeNull();
  });

  it('asks with the rule’s own tenant, variables and filters', () => {
    const d = {
      ...emptyDraft('other', 'demo', ''),
      keep: { vars: { ns: ['a'] }, filters: [{ label: 'env', value: 'prod' }] },
    };
    expect(countDraft(d, 'x{ns="$ns"}')).toMatchObject({
      tenant: 'other',
      queries: [
        {
          // Only of series with as many samples in the one half of the ten minutes as in the other, so a new metric says nothing.
          text:
            'quantile(0.5, count_over_time(x{ns="$ns"}[10m]) and (abs(count_over_time(x{ns="$ns"}[5m]) - ' +
            'count_over_time(x{ns="$ns"}[5m] offset 5m)) <= 1))',
          rate: 'off',
        },
      ],
      vars: { ns: ['a'] },
      filters: [{ label: 'env', value: 'prod' }],
    });
  });
});
