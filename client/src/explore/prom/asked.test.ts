// unit:prom-lists: what the lists read out of a text.
import { describe, expect, it } from 'vitest';
import { readProm } from '../../editor/lang/promql/read';
import {
  chosen,
  filtersOf,
  functionAt,
  groupsOf,
  isAuto,
  isBlank,
  isWhole,
  matchersOf,
  needOf,
} from './asked';

const filters = (text: string, at: number | null = null) =>
  [...filtersOf(chosen(readProm(text), at)).values()].map((f) => [
    f.label,
    f.is.join(' '),
    f.not.join(' '),
    f.other.map((m) => m.op + String(m.value)).join(' '),
  ]);

describe('unit:prom-lists what a text asks', () => {
  it.each([
    [
      'a{x="1",y!="2",x!=""}',
      [
        ['x', '1', '', '!='],
        ['y', '', '2', ''],
      ],
    ],
    ['a{x=~"1|2",x=~"1.*"}', [['x', '1 2', '', '=~1.*']]],
    ['a{x="1"} / b{x="2"}', [['x', '1 2', '', '']]],
    ['{__name__="a"}', []],
  ])('filters of %s', (text, want) => {
    expect(filters(text)).toEqual(want);
  });
  it('filters of one side', () => {
    expect(filters('a{x="1"} / b{x="2"}', 1)).toEqual([['x', '2', '', '']]);
  });
  it('sends what the text says, but no variable', () => {
    const [s] = readProm('{"a",x="1",y="$v",z=~"p.*"}').selectors;
    expect(matchersOf(s)).toEqual([
      { label: 'x', op: '=', value: '1' },
      { label: 'z', op: '=~', value: 'p.*' },
    ]);
  });
  it.each([
    ['sum by (x, y) (rate(a[5m]))', ['x', 'y']],
    ['topk(3, sum by (x) (a)) > 2', ['x']],
    ['histogram_quantile(0.9, sum by (le, x) (rate(a_bucket[5m])))', ['x']],
    ['sum by (x) (a) / sum by (x) (b)', ['x']],
    ['sum without (x) (a)', []],
    ['a', []],
  ])('groups of %s', (text, want) => {
    expect(groupsOf(readProm(text).root)).toEqual(want);
  });
  it.each([
    ['rate(a_total[5m])', ['rate']],
    ['time() - a', ['time_since']],
    ['sum(rate(a[5m] offset 1d)) * 60 > 5', ['offset', 'rate', 'sum', 'times', 'gt']],
    ['a / b', [null]],
    ['label_replace(a, "x", "$1", "y", "(.*)")', ['label_replace']],
    ['sort(a)', [null]],
  ])('functions of %s', (text, want) => {
    expect(readProm(text).steps.map(functionAt)).toEqual(want);
  });
  it('a query without a metric doesn’t run by itself', () => {
    const of = (t: string) => [isWhole(readProm(t)), isBlank(readProm(t))];
    expect(of('sum({})')).toEqual([false, true]);
    expect(of('{x="1"}')).toEqual([false, false]);
    expect(of('{__name__=~"a.*"}')).toEqual([true, false]);
    expect(of('vector(1)')).toEqual([true, false]);
    expect(of('a / {}')).toEqual([false, true]);
  });
  it('what the functions need, but not those set for the person', () => {
    const r = readProm('rate({}[5m])');
    expect(needOf(r, [])).toEqual({ fn: 'rate', types: ['counter', 'histogram'] });
    const auto = [{ fn: 'rate', from: 0, to: 4, why: 'kind' as const }];
    expect(needOf(r, auto)).toBeNull();
    expect(r.steps.map((s) => isAuto(s, auto))).toEqual([true]);
    expect(needOf(readProm('max_over_time({}[1h])'), [])?.types).toEqual(['gauge', 'summary']);
    const hq = 'histogram_quantile(0.9, sum by (le) (rate({}[5m])))';
    expect(needOf(readProm(hq), [])?.types).toEqual(['histogram']);
  });
});
