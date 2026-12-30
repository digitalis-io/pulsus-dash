/** `unit:prom-edit`: what each press writes, row by row (T09 §4.9). `[w]` stands for the rate window. */
import { describe, expect, it } from 'vitest';
import type { MadeMetric } from '../../../test/promFacts';
import { add, by, is, metric, not, off, presser, split } from '../../../test/promPress';
import type { Join, PromEdit } from './edit';

const L = { p: ['1', '2'], q: ['1', '2'], x: ['1', 'a', 'b', 'c'], y: ['u', 'v'], z: ['1', '2'] };
const M: Record<string, MadeMetric> = {
  a_total: { type: 'counter', series: 10, labels: L },
  many_total: { type: 'counter', series: 300, labels: L },
  b_total: { type: 'counter', series: 10, labels: { ...L, x: ['2', 'a'] } },
  c_total: { type: 'counter', series: 10, labels: { p: ['1'], y: ['s', 't'], z: ['1'] } },
  d_total: { type: 'counter', series: 10, labels: { p: ['1'], z: ['1'] } },
  part_total: { type: 'counter', labels: { y: ['u', 'v', 'w', 'k', 'l'] } },
  half_total: { type: 'counter', labels: { y: ['u', 'v', 'w'] } },
  g: {
    type: 'gauge',
    series: 25,
    labels: { p: ['1'], q: ['1'], y: ['u'], a: ['1'], b: ['1'], c: ['1'] },
  },
  k: { type: 'gauge', series: 25, labels: { p: ['1'], q: ['1'], y: ['u'] } },
  big: { type: 'gauge', series: 300, labels: { y: ['u'] } },
  u: { type: 'unknown', series: 5, labels: L },
  h: { type: 'histogram', series: 90, labels: L },
  b_info: {
    type: 'gauge',
    series: 9,
    labels: { p: ['1', '2'], q: ['1', '2'], n: ['n1'], r: ['r1'] },
  },
  y_info: { type: 'gauge', series: 9, labels: { p: ['1'], q: ['1'], n: ['n1'], y: ['u'] } },
};
const press = presser(M);

type Row = readonly [before: string, edits: readonly PromEdit[], after: string];
const rows = (name: string, list: readonly Row[]) => {
  it.each(list)(`${name}: %s %j`, (before, edits, after) => {
    expect(press(before, edits).text).toBe(after);
  });
};

const HQ = 'histogram_quantile(0.95, sum by (le) (rate(h_bucket[w])))';
const J = 'rate(a_total[w]) * on (p, q) group_left (n) max by (p, q, n) (b_info)';
const JY = 'rate(a_total[w]) * on (p, q) group_left (n) max by (p, q, n) (y_info)';
const A = 'rate(a_total[w])';
const B = 'rate(b_total[w])';

describe('unit:prom-edit a metric', () => {
  rows('chosen', [
    ['', [metric('a_total')], A],
    ['', [metric('many_total')], 'sum(rate(many_total[w]))'],
    ['', [metric('g')], 'g'],
    ['', [metric('big')], 'avg(big)'],
    ['', [metric('h')], HQ],
    ['', [metric('u')], 'u'],
    ['# why', [metric('g')], '# why\ng'],
    ['', [is('x', 'a')], '{x="a"}'],
    ['', [is('x', 'a'), metric('a_total')], 'rate(a_total{x="a"}[w])'],
    ['', [add('sum')], 'sum({})'],
    ['', [add('sum'), metric('a_total')], 'sum(rate(a_total[w]))'],
    ['', [add('sum'), metric('a_total'), by('y')], 'sum by (y) (rate(a_total[w]))'],
    ['', [add('absent'), metric('a_total')], 'absent(a_total)'],
    ['', [add('absent'), metric('h')], 'absent(h_bucket)'],
    ['', [add('max_over_time'), metric('a_total')], 'max_over_time(rate(a_total[w])[1h:])'],
    ['', [add('changes'), metric('a_total')], 'changes(a_total[1h])'],
    ['', [add('max_over_time'), metric('g')], 'max_over_time(g[1h])'],
    ['', [add('rate'), metric('h')], HQ],
    ['', [add('histogram_quantile'), metric('h')], HQ],
    ['rate(a_total{x="a"}[w])', [metric('g')], 'g'],
    ['rate(a_total{x="a",y="u"}[w])', [metric('g')], 'g{y="u"}'],
    [A, [metric('b_total')], B],
    ['increase(a_total[5m]) # c', [metric('b_total')], 'increase(b_total[5m]) # c'],
    ['', [metric('a_total'), metric('g')], 'g'],
    ['', [metric('h'), metric('a_total')], A],
    ['', [metric('h'), metric('g')], 'g'],
    ['', [metric('many_total'), metric('a_total')], A],
    ['max_over_time(rate(a_total[w])[1h:])', [metric('g')], 'max_over_time(g[1h])'],
    [
      'histogram_quantile(0.5, sum by (le, y) (rate(h_bucket[5m])))',
      [metric('g')],
      'sum by (y) (g)',
    ],
    ['g', [metric('a.b')], '{"a.b"}'],
    ['g{y="u"}', [metric('a.b')], '{"a.b",y="u"}'],
    ['{"a.b",y="u"}', [metric('g')], '{"g",y="u"}'],
    ['{__name__="u",y="u"}', [metric('g')], '{__name__="g",y="u"}'],
    ['{__name__=~"u|k"}', [metric('g')], '{__name__="g"}'],
    ['g', [metric('on')], '{"on"}'],
    ['a_total / a_total offset 1d', [metric('u')], 'u / u offset 1d'],
    [`${A} / ${B}`, [metric('u')], '! oneSide'],
    [`${A} / ${B}`, [metric('u', 1)], `${A} / rate(u[w])`],
    [J, [metric('many_total', 0)], J.replace('a_total', 'many_total')],
    [J, [metric('c_total', 0)], '! noLabel'],
    ['rate($m[5m])', [metric('u')], '! hand'],
  ]);
  it('says what went and marks what was set', () => {
    expect(press('', [metric('a_total')]).auto).toEqual(['rate']);
    expect(press('', [metric('h')]).auto).toEqual(['histogram_quantile', 'sum', 'rate']);
    expect(press('', [metric('big')]).auto).toEqual(['avg']);
    expect(press('rate(a_total{x="a"}[w])', [metric('g')]).said).toEqual([
      'filterWent x',
      'stepWent rate',
    ]);
  });
  rows('taken out', [
    ['', [metric('a_total'), { do: 'noMetric' }], ''],
    ['', [is('x', 'a'), metric('a_total'), { do: 'noMetric' }], '{x="a"}'],
    ['sum by (y) (rate(a_total[5m]))', [{ do: 'noMetric' }], 'sum by (y) (rate({}[5m]))'],
    ['{"a.b",y="u"}', [{ do: 'noMetric' }], '{y="u"}'],
  ]);
});

describe('unit:prom-edit values of a label', () => {
  rows('one metric', [
    ['g{x="a"}', [is('x', 'b')], '! noLabel'],
    ['u{x="a"}', [is('x', 'b')], 'u{x=~"a|b"}'],
    ['u{x=~"a|b"}', [is('x', 'a')], 'u{x="b"}'],
    ['u{x="a"}', [is('x', 'a')], 'u'],
    ['u{x="a"}', [not('x', 'c')], 'u{x!="c"}'],
    ['u{x!="c"}', [not('x', 'b')], 'u{x!~"c|b"}'],
    ['u{x!~"c|b"}', [not('x', 'c')], 'u{x!="b"}'],
    ['u{x!="c"}', [is('x', 'c')], 'u{x="c"}'],
    ['u{x=~"a.*"}', [is('x', 'b')], 'u{x=~"a.*",x="b"}'],
    ['u{x=~"$v"}', [is('x', 'b')], '! hand'],
    ['u{x="$v", y="u"}', [is('z', '1')], 'u{x="$v", y="u", z="1"}'],
    ["u{ x = 'a' , y='u',}", [is('x', 'b')], "u{ x =~ 'a|b' , y='u',}"],
    ["u{ x = 'a' , y='u',}", [is('x', 'a')], "u{ y='u',}"],
    ['u{x="a",y="u"}', [is('y', 'u')], 'u{x="a"}'],
    ['u{x="a.b"}', [is('x', 'a')], 'u{x=~"a\\\\.b|a"}'],
    ['u{x!=""}', [is('x', 'a')], 'u{x="a"}'],
    ['u{x!=""}', [not('x', 'a')], 'u{x!="",x!="a"}'],
    ['u{x="gone"}', [is('x', 'gone2')], '! wouldEmpty'],
    ['{x="a"}', [is('y', 'u')], '{x="a",y="u"}'],
    ['sum(rate(u{x="a"} [5m])) # x="a"', [is('x', 'a')], 'sum(rate(u [5m])) # x="a"'],
    ['u{x="a", # one\n y="u"}', [is('x', 'a')], 'u{ # one\ny="u"}'],
  ]);
  it('escapes for the text and for the pattern', () => {
    const odd = presser({
      m: { type: 'gauge', labels: { x: ['a"b\\', '$v', 'c|d'], 'k.l': ['1'] } },
    });
    expect(odd('m', [is('x', 'a"b\\')]).text).toBe('m{x="a\\"b\\\\"}');
    expect(odd('m', [is('x', '$v')]).text).toBe('m{x="\\x24v"}');
    expect(odd('m{x="c|d"}', [is('x', '$v')]).text).toBe('m{x=~"c\\\\|d|\\\\\\x24v"}');
    expect(odd('m', [is('k.l', '1')]).text).toBe('m{"k.l"="1"}');
  });
  it('says which values gave way', () => {
    expect(press('u{x="a"}', [not('x', 'c')]).said).toEqual(['valuesWent x']);
    expect(press('u{x!="c"}', [is('x', 'c')]).said).toEqual([]);
  });

  rows('two sides', [
    [J, [is('x', '1')], J.replace('a_total', 'a_total{x="1"}')],
    [J, [is('p', '1')], J.replace('a_total', 'a_total{p="1"}')],
    [J, [is('n', 'n1')], J.replace('b_info', 'b_info{n="n1"}')],
    [J, [is('r', 'r1')], J.replace('b_info', 'b_info{r="r1"}')],
    [J, [is('p', '1', 1)], J.replace('b_info', 'b_info{p="1"}')],
    ['a_total / b_total', [is('x', 'a')], 'a_total{x="a"} / b_total{x="a"}'],
    ['a_total / b_total', [is('x', '1')], '! wouldEmpty'],
    ['a_total / b_total', [is('x', '1', 0)], '! wouldEmpty'],
    ['a_total / b_total', [not('x', '1')], 'a_total{x!="1"} / b_total{x!="1"}'],
    ['a_total{x="a"} / b_total{x="a"}', [is('x', 'a')], 'a_total / b_total'],
    [
      'sum by (x) (a_total) / sum by (x) (b_total)',
      [is('x', 'a')],
      'sum by (x) (a_total{x="a"}) / sum by (x) (b_total{x="a"})',
    ],
    [`sum(${A}) / sum(${B})`, [is('x', '1')], `sum(rate(a_total{x="1"}[w])) / sum(${B})`],
    [
      `sum(${A}) / sum(${B})`,
      [is('x', 'a')],
      'sum(rate(a_total{x="a"}[w])) / sum(rate(b_total{x="a"}[w]))',
    ],
    [`sum(${A}) / sum(${B})`, [is('x', 'nowhere')], '! wouldEmpty'],
    [`sum(${A}) / sum(${B})`, [is('no', 'a')], '! noLabel'],
    [`sum(rate(a_total{x="1"}[w])) / sum(${B})`, [is('x', '1')], `sum(${A}) / sum(${B})`],
    ['a_total and b_total', [not('x', '1')], 'a_total{x!="1"} and b_total'],
    ['a_total unless on (p) b_total', [is('x', '1')], 'a_total{x="1"} unless on (p) b_total'],
    ['a_total or b_total', [is('x', '1')], 'a_total{x="1"} or b_total'],
    ['a_total or b_total', [is('x', 'a')], 'a_total{x="a"} or b_total{x="a"}'],
    [`${A} > 5`, [is('x', 'a')], 'rate(a_total{x="a"}[w]) > 5'],
    ['a_total / new_metric', [is('x', 'a')], '! labelsUnknown'],
    ['time() - g', [is('y', 'u')], 'time() - g{y="u"}'],
  ]);
  it('says where a value is not', () => {
    expect(press(`sum(${A}) / sum(${B})`, [is('x', '1')]).said).toEqual(['valueOnlyIn x a_total']);
    expect(press('a_total or b_total', [is('x', '1')]).said).toEqual(['linesStay x b_total']);
  });
});

describe('unit:prom-edit patterns', () => {
  const pattern = (
    how: 'contains' | 'starts' | 'ends' | 'matches' | 'has' | 'hasNot',
    text = '',
    no = false,
  ): PromEdit => ({
    do: 'pattern',
    label: 'x',
    how,
    text,
    not: no,
  });
  rows('one', [
    ['u', [pattern('contains', 'a.b')], 'u{x=~".*a\\\\.b.*"}'],
    ['u', [pattern('starts', 'a')], 'u{x=~"a.*"}'],
    ['u', [pattern('ends', 'a', true)], 'u{x!~".*a"}'],
    ['u', [pattern('matches', '(?i)a+')], 'u{x=~"(?i)a+"}'],
    ['u{y="u"}', [pattern('starts', 'a'), pattern('starts', 'a')], 'u{y="u"}'],
    ['u', [pattern('has')], 'u{x!=""}'],
    ['u{x!=""}', [pattern('has')], 'u'],
    ['u', [pattern('hasNot')], 'u{x=""}'],
    ['u{x=""}', [pattern('has')], 'u{x!=""}'],
    ['u{x="a"}', [pattern('hasNot')], 'u{x=""}'],
    ['u{x="a"}', [pattern('has')], '! same'],
    ['u{x=~"a|"}', [pattern('has')], 'u{x="a"}'],
    ['u', [pattern('contains')], '! same'],
    ['u{x="a",x=~"b.*",y="u"}', [{ do: 'clearLabel', label: 'x' }], 'u{y="u"}'],
    ['u{x=~"$v"}', [{ do: 'clearLabel', label: 'x' }], 'u'],
    ['u', [{ do: 'clearLabel', label: 'x' }], '! same'],
  ]);
});

describe('unit:prom-edit group by', () => {
  rows('one side', [
    [A, [by('y')], `sum by (y) (${A})`],
    ['a_total', [by('y')], `sum by (y) (${A})`],
    ['g', [by('y')], 'avg by (y) (g)'],
    ['sum without (z) (u)', [by('y')], 'sum by (y) (u)'],
    ['sum(u)', [by('y')], 'sum by (y) (u)'],
    ['sum(u) by (z)', [by('y')], 'sum(u) by (z, y)'],
    [HQ, [by('y')], HQ.replace('(le)', '(le, y)')],
    [HQ, [by('le')], '! same'],
    [HQ, [by('y'), off('y')], HQ],
    [
      'histogram_quantile(0.9, rate(h_bucket[5m]))',
      [by('y')],
      'histogram_quantile(0.9, sum by (le, y) (rate(h_bucket[5m])))',
    ],
    ['max by (a) (sum by (a, b) (g))', [by('c')], 'max by (a, c) (sum by (a, b, c) (g))'],
    ['max by (a) (sum by (a, b) (g))', [by('b')], 'max by (a, b) (sum by (a, b) (g))'],
    ['max by (a) (sum by (a, b) (g))', [off('a')], 'max(sum by (b) (g))'],
    ['topk(10, g)', [by('y')], 'topk(10, avg by (y) (g))'],
    ['topk(10, a_total)', [by('y')], `topk(10, sum by (y) (${A}))`],
    ['topk by (a) (3, g)', [by('y')], 'topk by (a) (3, avg by (a, y) (g))'],
    ['g', [by('x')], '! noLabel'],
    ['g > 90', [by('y')], 'avg by (y) (g) > 90'],
    ['a_total > 90', [by('y')], `sum by (y) (${A}) > 90`],
    ['g{a="1"}', [by('y'), by('a'), off('y'), off('a')], 'g{a="1"}'],
    ['avg(g)', [by('y'), off('y')], 'avg(g)'],
    ['max_over_time(sum by (a) (g)[1h:])', [by('y')], 'max_over_time(sum by (a, y) (g)[1h:])'],
    [
      'max_over_time(rate(a_total[5m])[1h:])',
      [by('y')],
      'sum by (y) (max_over_time(rate(a_total[5m])[1h:]))',
    ],
    [
      'label_replace(g, "to", "$1", "a", "(.*)")',
      [by('to')],
      'avg by (to) (label_replace(g, "to", "$1", "a", "(.*)"))',
    ],
    [
      'label_replace(g, "to", "$1", "a", "(.*)")',
      [by('y')],
      'avg by (y) (label_replace(g, "to", "$1", "a", "(.*)"))',
    ],
    ['sum by ($l) (g)', [by('y')], '! hand'],
    ['absent(g)', [by('y')], '! noLabel'],
    ['', [by('y')], 'avg by (y) ({})'],
    ['', [by('y'), metric('a_total')], `sum by (y) (${A})`],
    ['', [by('y'), metric('g')], 'avg by (y) (g)'],
    ['', [by('y'), metric('h')], HQ.replace('(le)', '(le, y)')],
    ['', [metric('a_total'), by('y'), metric('g')], 'avg by (y) (g)'],
  ]);

  rows('a join', [
    [J, [by('y')], `sum by (y) (${J})`],
    [`sum by (n) (${J})`, [by('y')], `sum by (n, y) (${J})`],
    [JY, [by('y')], `sum by (y) (${JY})`],
    [J, [by('n')], `sum by (n) (${J})`],
    [
      `sum by (n) (sum by (p, q) (${A}) * on (p, q) group_left (n) max by (p, q, n) (b_info))`,
      [by('y')],
      `sum by (n, y) (sum by (p, q, y) (${A}) * on (p, q) group_left (n) max by (p, q, n) (b_info))`,
    ],
    [
      `sum by (n) (${J})`,
      [by('r')],
      `sum by (n, r) (${A} * on (p, q) group_left (n, r) max by (p, q, n, r) (b_info))`,
    ],
    [J, [by('no')], '! noLabel'],
    ['g > on (p, q) group_left () k', [by('y')], 'avg by (y) (g > on (p, q) group_left () k)'],
  ]);
  it('takes nothing from a join whose pairs have two values of the label', () => {
    expect(presser(M, { oneValue: () => false })(J, [by('r')]).text).toBe('! manyToMany');
    expect(presser(M, { oneValue: () => null })(J, [by('r')]).text).toBe('! labelsUnknown');
  });

  const SPLIT = `sum by (y) (${A}) / on () group_left () sum(rate(c_total[w]))`;
  rows('two sides', [
    [`${A} / ${B}`, [by('y')], `sum by (y) (${A}) / sum by (y) (${B})`],
    [`${A} / on (p, q) ${B}`, [by('y')], `sum by (y) (${A}) / sum by (y) (${B})`],
    [`${A} / ignoring (r) ${B}`, [by('y')], `sum by (y) (${A}) / sum by (y) (${B})`],
    [`sum(${A}) / sum(${B})`, [by('y')], `sum by (y) (${A}) / sum by (y) (${B})`],
    [
      `sum by (z) (${A}) / on (z) sum by (z) (${B})`,
      [by('y')],
      `sum by (z, y) (${A}) / on (z, y) sum by (z, y) (${B})`,
    ],
    [`sum(${A}) / sum(rate(c_total[w]))`, [by('y')], '! noCommonValue'],
    [`sum(${A}) / sum(rate(d_total[w]))`, [by('y')], '! noLabel'],
    [`sum(${A}) / sum(rate(c_total[w]))`, [split('y')], SPLIT],
    [`sum(${A}) / sum(rate(c_total[w]))`, [split('y', 0)], SPLIT],
    [`${A} / rate(c_total[w])`, [split('y')], SPLIT],
    [
      `sum(rate(c_total[w])) / sum(${A})`,
      [split('y', 1)],
      `sum(rate(c_total[w])) / on () group_right () sum by (y) (${A})`,
    ],
    [
      `sum by (z) (${A}) / sum by (z) (rate(d_total[w]))`,
      [split('y')],
      `sum by (z, y) (${A}) / on (z) group_left () sum by (z) (rate(d_total[w]))`,
    ],
    [`sum(${A}) / sum(${B})`, [{ do: 'group', label: 'y', on: true, at: 0 }], '! oneSide'],
    [`${A} / ${B} > 90`, [by('y')], `sum by (y) (${A}) / sum by (y) (${B}) > 90`],
    ['a_total + b_total', [by('y')], `sum by (y) (${A}) + sum by (y) (${B})`],
    ['a_total - b_total', [by('y')], `sum by (y) (${A}) - sum by (y) (${B})`],
    ['a_total / new_metric', [by('y')], '! labelsUnknown'],
    ['g and on (p) k', [by('y')], 'avg by (y) (g and on (p) k)'],
    ['g or k', [by('y')], 'avg by (y) (g or k)'],
    ['g and on (p) k', [by('b')], 'avg by (b) (g and on (p) k)'],
  ]);
  it('says what it did to two sides', () => {
    expect(press(`${A} / on (p, q) ${B}`, [by('y')]).said).toEqual(['wordsWent on', 'bothSides']);
    expect(press(`sum(${A}) / sum(rate(c_total[w]))`, [split('y')]).said).toEqual([
      'oneForAll y c_total',
    ]);
    expect(press('sum(part_total) / sum(half_total)', [by('y')]).said).toEqual([
      'onlyIn y part_total 2',
    ]);
    expect(press('max by (a) (sum by (a, b) (g))', [off('a')]).said).toEqual(['groupsWent a']);
    expect(press('sum without (z) (u)', [by('y')]).said).toEqual(['withoutWent sum']);
  });

  // `unit:prom-edit-product`
  rows('products', [
    ['g * k', [by('y')], 'avg by (y) (g * k)'],
    [`${A} * ${B}`, [by('y')], `sum by (y) (${A} * ${B})`],
    [`${A} % ${B}`, [by('y')], `sum by (y) (${A} % ${B})`],
    [`${A} ^ ${B}`, [by('y')], `sum by (y) (${A} ^ ${B})`],
    [`${A} * on (p, y) ${B}`, [by('y')], `sum by (y) (${A} * on (p, y) ${B})`],
    // Pairs by p and q have only these labels: by y there would be one line without a name.
    [`${A} * on (p, q) ${B}`, [by('y')], '! noLabel'],
    [`sum(${A}) * sum(${B})`, [by('y')], `sum by (y) (${A}) * sum by (y) (${B})`],
    [`${A} * ${B} / ${B}`, [by('y')], `sum by (y) (${A} * ${B}) / sum by (y) (${B})`],
  ]);
});

describe('unit:prom-edit functions', () => {
  const ways: Row[] = [
    ['a_total', [add('sum')], `sum(${A})`],
    ['a_total', [add('topk')], `topk(10, ${A})`],
    ['a_total', [add('quantile')], `quantile(0.95, ${A})`],
    ['a_total', [add('count_values')], `count_values("value", ${A})`],
    ['a_total', [add('times')], `${A} * 100`],
    ['a_total', [add('abs')], `abs(${A})`],
    ['a_total', [add('offset')], 'rate(a_total[w] offset 1d)'],
    ['a_total', [add('at')], 'rate(a_total[w] @ end())'],
    ['a_total', [add('change')], `(${A} / rate(a_total[w] offset 1d) - 1) * 100`],
    ['a_total', [add('increase')], 'increase(a_total[1h])'],
    ['a_total', [add('changes')], 'changes(a_total[1h])'],
    ['a_total', [add('max_over_time')], `max_over_time(${A}[1h:])`],
    ['a_total', [add('predict_linear')], `predict_linear(${A}[1h:], 14400)`],
    ['a_total', [add('quantile_over_time')], `quantile_over_time(0.95, ${A}[1h:])`],
    ['a_total', [add('absent')], 'absent(a_total)'],
    ['a_total', [add('time_since')], 'time() - a_total'],
    ['a_total', [add('count')], 'count(a_total)'],
    ['a_total', [add('absent_over_time')], 'absent_over_time(a_total[15m])'],
  ];
  rows('on a bare counter', ways);
  rows('on its rate, set by the person', [
    [A, [add('sum')], `sum(${A})`],
    [A, [add('offset')], 'rate(a_total[w] offset 1d)'],
    [A, [add('increase')], 'increase(a_total[1h])'],
    ['rate(a_total[5m])', [add('irate')], 'irate(a_total[5m])'],
    [A, [add('changes')], `changes(${A}[1h:])`],
    [A, [add('max_over_time')], `max_over_time(${A}[1h:])`],
    [A, [add('absent')], `absent(${A})`],
    [A, [add('rate')], '! same'],
  ]);
  it('gives the same on a rate that was set', () => {
    for (const [before, edits, after] of ways)
      expect(press('', [metric(before), ...edits]).text).toBe(after);
    expect(press('', [metric('a_total'), add('absent')]).said).toEqual(['stepWent rate']);
  });
  it('writes no rate when the server draws none', () => {
    expect(press('a_total', [add('sum')], { rate: false }).text).toBe('sum(a_total)');
    expect(press('a_total', [by('y')], { rate: false }).text).toBe('sum by (y) (a_total)');
  });
  rows('others', [
    ['h_bucket', [add('abs')], 'abs(sum by (le) (rate(h_bucket[w])))'],
    ['h_bucket', [add('histogram_quantile')], HQ],
    ['g', [add('rate')], '! needsCounter'],
    ['g', [add('histogram_quantile')], '! needsHistogram'],
    ['g', [add('max_over_time')], 'max_over_time(g[1h])'],
    ['avg by (y) (g)', [add('max_over_time')], 'max_over_time(avg by (y) (g)[1h:])'],
    ['sum by (y) (g)', [add('max')], 'max by (y) (g)'],
    ['sum by (y) (g)', [add('sum')], '! same'],
    ['sum by (y) (g)', [add('quantile')], 'quantile by (y) (0.95, g)'],
    ['quantile by (y) (0.95, g)', [add('sum')], 'sum by (y) (g)'],
    ['topk(10, sum by (y) (g))', [add('max')], 'topk(10, max by (y) (g))'],
    [HQ, [add('avg')], `avg(${HQ})`],
    ['topk(10, g)', [add('bottomk')], 'bottomk(10, g)'],
    [
      'sum by (a) (g)',
      [add('topk', { numbers: ['3'], labels: ['y'] })],
      'topk by (y) (3, sum by (a, y) (g))',
    ],
    ['a_total + b_total', [add('times')], '(a_total + b_total) * 100'],
    ['g * 2', [add('gt', { numbers: ['5'], bool: true })], 'g * 2 > bool 5'],
    ['g > 2', [add('plus')], '(g > 2) + 1'],
    ['g', [add('clamp')], 'clamp(g, 0, 100)'],
    ['g', [add('round')], 'round(g)'],
    ['g # c', [add('hour')], 'hour(g) # c'],
    ['g offset 1h', [add('offset')], 'g offset 1d'],
    ['g offset 1h', [add('change')], '! hand'],
    ['g - k # c', [add('change')], '((g - k) / (g offset 1d - k offset 1d) - 1) * 100 # c'],
    [HQ, [add('histogram_average')], 'sum(rate(h_sum[w])) / sum(rate(h_count[w]))'],
    [
      HQ.replace('(le)', '(le, y)').replace('h_bucket', 'h_bucket{x="a"}'),
      [add('histogram_average')],
      'sum by (y) (rate(h_sum{x="a"}[w])) / sum by (y) (rate(h_count{x="a"}[w]))',
    ],
    [HQ, [add('histogram_share')], 'sum(rate(h_bucket{le="0.5"}[w])) / sum(rate(h_count[w]))'],
    [HQ, [add('histogram_rate')], 'sum(rate(h_count[w]))'],
    [HQ, [add('histogram_average'), add('histogram_quantile')], HQ],
    [
      HQ,
      [add('histogram_average'), by('y')],
      'sum by (y) (rate(h_sum[w])) / sum by (y) (rate(h_count[w]))',
    ],
    ['g', [add('histogram_average')], '! needsHistogram'],
    [
      'g',
      [add('label_replace', { replace: { from: 'y', pattern: '(.*)-.*', to: 't', with: '$1' } })],
      'label_replace(g, "t", "$1", "y", "(.*)-.*")',
    ],
    [
      'g',
      [add('label_join', { join: { from: ['y', 'a'], separator: '-', to: 't' } })],
      'label_join(g, "t", "-", "y", "a")',
    ],
    ['rate(a_total[$w])', [add('sum')], 'sum(rate(a_total[$w]))'],
    ['a_total[5m]', [add('sum')], '! hand'],
    ['sum(g', [add('abs')], '! error'],
  ]);

  const join = (more: Partial<Join>): Join => ({
    metric: 'b_info',
    on: ['p', 'q'],
    dropped: [],
    left: 6,
    paired: 6,
    many: 'left',
    ...more,
  });
  it('joins two metrics', () => {
    const label = (j: Join) => add('label_from', { labels: ['n'] }, j);
    expect(press('a_total', [label(join({}))]).text).toBe(J);
    expect(press(`sum by (y) (${A})`, [label(join({}))]).text).toBe(`sum by (y) (${J})`);
    const some = press(A, [label(join({ paired: 5, dropped: ['c'] }))]);
    expect(some.said).toEqual(['leftOut b_info 1', 'notCompared c b_info']);
    expect(press(J, [add('label_from', { labels: ['r'], metric: 'b_info' })]).text).toBe(
      `${A} * on (p, q) group_left (n, r) max by (p, q, n, r) (b_info)`,
    );
    expect(press(A, [label(join({ many: 'both' }))]).text).toBe('! manyToMany');
    expect(press(A, [label(join({ paired: 0 }))]).text).toBe('! noCommonValue');
    expect(press(A, [add('label_from', { labels: ['n'], metric: 'b_info' })]).text).toBe(
      '! labelsUnknown',
    );

    const divide = (m: string, j?: Join, more = {}) => add('divide_by', { metric: m, ...more }, j);
    const all = { on: ['p', 'q', 'y'], many: 'none' } as const;
    expect(press('k', [divide('k')]).text).toBe('k / k');
    expect(press('k', [divide('g', join({ ...all, metric: 'g' }))]).text).toBe(
      'k / on (p, q, y) g',
    );
    const same = presser({ ...M, k2: M['k'] as MadeMetric });
    expect(same('k', [divide('k2', join({ ...all, metric: 'k2' }))]).text).toBe('k / k2');
    expect(press('a_total', [divide('k', join({ metric: 'k' }))]).text).toBe(
      `${A} / on (p, q) group_left () k`,
    );
    expect(press('g', [divide('k', join({ metric: 'k', many: 'both' }))]).text).toBe(
      '! manyToMany',
    );
    expect(
      press('g', [divide('k', join({ metric: 'k', many: 'both' }), { addUp: true })]).text,
    ).toBe('sum by (p, q) (g) / sum by (p, q) (k)');
    expect(press(`sum by (y) (${A})`, [divide('b_total')]).text).toBe(
      `sum by (y) (${A}) / sum by (y) (${B})`,
    );
    expect(press(`sum by (y, z) (${A})`, [divide('d_total')]).text).toBe(
      `sum by (y, z) (${A}) / on (z) group_left () sum by (z) (rate(d_total[w]))`,
    );
    expect(press('sum(g) + 1', [add('share_of', { metric: 'k' })]).text).toBe(
      '(sum(g) + 1) / sum(k) * 100',
    );
    expect(press('g', [add('and', { metric: 'k' }, join({ metric: 'k' }))]).text).toBe(
      'g and on (p, q) k',
    );
  });
});

describe('unit:prom-edit steps', () => {
  const drop = (step: number): PromEdit => ({ do: 'drop', step });
  const move = (step: number, to: 1 | -1): PromEdit => ({ do: 'move', step, by: to });
  const set = (step: number, arg: Extract<PromEdit, { do: 'set' }>['arg']): PromEdit => ({
    do: 'set',
    step,
    arg,
  });
  rows('taken out', [
    ['a_total / b_total', [drop(0)], 'a_total'],
    [J, [drop(2)], A],
    ['(a_total + b_total) * 100', [drop(1)], 'a_total + b_total'],
    ['sum((a_total + b_total) * 100) / 5', [drop(1)], 'sum(a_total + b_total) / 5'],
    ['sum(a_total + b_total) * 2', [drop(1)], '(a_total + b_total) * 2'],
    ['max_over_time(rate(a_total[5m])[1h:])', [drop(0)], 'max_over_time(a_total[1h])'],
    ['max_over_time(rate(a_total[5m])[1h:1m])', [drop(0)], 'max_over_time(a_total[1h:1m])'],
    ['rate(a_total[5m] offset 1d @ end())', [drop(0)], 'rate(a_total[5m] @ end())'],
    ['time() - g', [drop(0)], 'g'],
    ['sum( # why\n g # note\n)', [drop(0)], '# why\ng # note\n'],
    ['label_replace(g, "a", "$1", "b", "c")', [drop(0)], 'g'],
    ['a_total[5m:]', [drop(0)], '! hand'],
  ]);
  rows('moved', [
    ['sum(rate(a_total[5m]))', [move(1, -1)], '! rateFirst'],
    ['sum(rate(a_total[5m]))', [move(0, 1)], '! rateFirst'],
    ['abs(sum by (y) (g))', [move(0, 1)], 'sum by (y) (abs(g))'],
    ['abs(sum by (y) (g))', [move(1, -1)], 'sum by (y) (abs(g))'],
    ['abs(g + 1)', [move(0, 1)], 'abs(g) + 1'],
    ['abs(g) * 2', [move(0, 1)], 'abs(g * 2)'],
    ['(g + 1) * 2', [move(0, 1)], 'g * 2 + 1'],
    ['g * 2 + 1', [move(0, 1)], '(g + 1) * 2'],
    ['avg(max_over_time(g[1h]))', [move(0, 1)], 'max_over_time(avg(g)[1h:])'],
    ['max_over_time(avg(g)[1h:])', [move(0, 1)], 'avg(max_over_time(g[1h]))'],
    [HQ, [move(1, 1)], '! needsHistogram'],
    ['abs(g / k)', [move(1, -1)], '! oneSide'],
  ]);
  rows('given other values', [
    [A, [set(0, { window: '5m' })], 'rate(a_total[5m])'],
    ['rate(a_total[$w])', [set(0, { window: '5m' })], '! hand'],
    ['rate(a_total[5m])', [set(0, { window: 'x' })], '! wouldChange'],
    ['sum(rate(a_total[5m]))', [set(0, { unit: 'minute' })], 'sum(rate(a_total[5m]) * 60)'],
    ['rate(a_total[5m]) * 60', [set(0, { unit: 'hour' })], 'rate(a_total[5m]) * 3600'],
    ['rate(a_total[5m]) * 60', [set(0, { unit: 'second' })], 'rate(a_total[5m])'],
    ['max_over_time(sum(g)[1h:])', [set(1, { step: '1m' })], 'max_over_time(sum(g)[1h:1m])'],
    ['max_over_time(sum(g)[1h:1m])', [set(1, { step: '' })], 'max_over_time(sum(g)[1h:])'],
    ['sum by (y) (g)', [set(0, { how: 'without', labels: ['y'] })], 'sum without (y) (g)'],
    ['sum without (y) (g)', [set(0, { how: 'by', labels: [] })], 'sum(g)'],
    [
      'max by (a) (sum by (a) (g))',
      [set(1, { labels: ['a', 'y'] })],
      'max by (a, y) (sum by (a, y) (g))',
    ],
    [HQ, [set(1, { labels: ['y'] })], HQ.replace('(le)', '(le, y)')],
    [HQ, [set(2, { numbers: ['0.5'] })], HQ.replace('0.95', '0.5')],
    ['topk(10, g)', [set(0, { numbers: ['3'], labels: ['y'] })], 'topk by (y) (3, g)'],
    ['g > 5', [set(0, { bool: true })], 'g > bool 5'],
    ['g > bool 5', [set(0, { bool: false, numbers: ['7'] })], 'g > 7'],
    ['g offset 1d', [set(0, { window: '7d' })], 'g offset 7d'],
    ['g @ end()', [set(0, { text: 'start' })], 'g @ start()'],
    ['count_values("v", g)', [set(0, { text: 'w' })], 'count_values("w", g)'],
    ['topk($n, g)', [set(0, { numbers: ['3'] })], '! hand'],
  ]);
  it('makes a step the person’s once it is changed', () => {
    const { auto } = press('', [metric('h'), set(2, { numbers: ['0.5'] })]);
    expect(auto).toEqual(['sum', 'rate']);
  });
});

describe('unit:prom-edit the three long queries', () => {
  const K = {
    h: {
      type: 'histogram',
      labels: { job: ['shop', 'cart'], status: ['200', '500'], route: ['/'], y: ['u'] },
    },
    c: {
      type: 'counter',
      labels: { image: ['i'], namespace: ['x'], pod: ['1'], container: ['c'] },
    },
    i: { type: 'gauge', labels: { node: ['n1'], namespace: ['x'], pod: ['1'] } },
    f: { type: 'gauge', labels: { instance: ['x'], y: ['u'] } },
    t: { type: 'gauge', labels: { instance: ['x'], y: ['u'] } },
  } as const;
  const go = presser(K);
  const one =
    'histogram_quantile(0.95, sum by (le, route) (rate(h_bucket{job=~"shop|cart",status!~"5.."}[w])))';
  const two = 'sum by (node) (rate(c{image!=""}[w]) * on (namespace, pod) group_left (node) i)';
  const three = '(1 - f / t) * 100 > 90';
  it.each<Row>([
    [one, [is('job', 'shop')], one.replace('=~"shop|cart"', '="cart"')],
    [one, [by('y')], one.replace('(le, route)', '(le, route, y)')],
    [one, [{ do: 'set', step: 0, arg: { window: '5m' } }], one.replace('[w]', '[5m]')],
    [two, [is('node', 'n1')], two.replace(' i)', ' i{node="n1"})')],
    [two, [is('namespace', 'x')], two.replace('image!=""', 'image!="",namespace="x"')],
    [two, [by('container')], two.replace('by (node)', 'by (node, container)')],
    [three, [is('instance', 'x')], '(1 - f{instance="x"} / t{instance="x"}) * 100 > 90'],
    [three, [by('y')], '(1 - sum by (y) (f) / sum by (y) (t)) * 100 > 90'],
  ])('%s %j', (before, edits, after) => {
    expect(go(before, edits).text).toBe(after);
  });
});
