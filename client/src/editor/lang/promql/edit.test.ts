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
/** What a press writes: worth 1, whatever the metric is. */
const LENT = J.replace('max by', 'group by');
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
    ['u{x=~"a.*"}', [is('x', 'a')], 'u{x=~"a.*",x="a"}'],
    // The pattern stands beside it and lets it not through.
    ['u{x=~"a.*"}', [is('x', 'b')], '! wouldEmpty'],
    ['a_total{p=~"1.*"}', [is('p', '2')], '! wouldEmpty'],
    ['a_total{p=~"1.*",p="1"}', [is('p', '2')], '! wouldEmpty'],
    ['a_total{p!~"1.*"}', [is('p', '1')], '! wouldEmpty'],
    ['{p=~"1.*"}', [is('p', '2')], '! wouldEmpty'],
    ['a_total{p=~"1.*"}', [not('p', '2')], 'a_total{p=~"1.*",p!="2"}'],
    // Three repeats, a count, a class by its name: read here as at the database; a class of Unicode isn't, and says nothing.
    ['u{x=~"a.*b.*c.*"}', [is('x', 'b')], '! wouldEmpty'],
    ['u{x=~"(a+)+"}', [is('x', 'b')], '! wouldEmpty'],
    ['u{x=~"[[:alpha:]]{1,2}"}', [is('x', 'b')], 'u{x=~"[[:alpha:]]{1,2}",x="b"}'],
    ['u{x=~"\\\\pL"}', [is('x', 'b')], 'u{x=~"\\\\pL",x="b"}'],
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
    expect(presser(M, { oneValue: () => false })(J, [by('r')]).text).toBe('! severalValues');
    expect(presser(M, { oneValue: () => null })(J, [by('r')]).text).toBe('! onlyLent');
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
    expect(press('a_total', [label(join({}))]).text).toBe(LENT);
    expect(press(`sum by (y) (${A})`, [label(join({}))]).text).toBe(`sum by (y) (${LENT})`);
    const some = press(A, [label(join({ paired: 5, dropped: ['c'] }))]);
    expect(some.said).toEqual(['leftOut b_info 1', 'notCompared c b_info']);
    expect(press(J, [add('label_from', { labels: ['r'], metric: 'b_info' })]).text).toBe(
      `${A} * on (p, q) group_left (n, r) max by (p, q, n, r) (b_info)`,
    );
    expect(press(LENT, [add('label_from', { labels: ['r'], metric: 'b_info' })]).text).toBe(
      `${A} * on (p, q) group_left (n, r) group by (p, q, n, r) (b_info)`,
    );
    expect(press(A, [label(join({ many: 'both' }))]).text).toBe('! manyToMany');
    // Several series of the lender for a pair are one, if they agree on the label.
    expect(press(A, [label(join({ many: 'both', brings: ['n'] }))]).text).toBe(LENT);
    expect(press(A, [label(join({ many: 'right', brings: ['r'] }))]).text).toBe('! severalValues');
    expect(press(A, [label(join({ paired: 0 }))]).text).toBe('! noCommonValue');
    expect(press(A, [add('label_from', { labels: ['n'], metric: 'b_info' })]).text).toBe(
      '! labelsUnknown',
    );

    const divide = (m: string, j?: Join, more = {}) => add('divide_by', { metric: m, ...more }, j);
    const all = { on: ['p', 'q', 'y'], many: 'none' } as const;
    expect(press('k', [divide('k')]).text).toBe('! sameSides');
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
  it('narrows the metric that lends, where it would lend two values', () => {
    const filters = [
      { label: 'p', op: '=', value: '1' },
      { label: 'q', op: '=~', value: '1|2' },
    ] as const;
    expect(
      press('a_total{p="1"}', [add('label_from', { labels: ['n'], filters }, join({}))]).text,
    ).toBe(
      'rate(a_total{p="1"}[w]) * on (p, q) group_left (n) group by (p, q, n) (b_info{p="1",q=~"1|2"})',
    );
  });
  it('says of lines that are added up which have no partner', () => {
    const shared = [
      { label: 'y', both: 1, left: 2, right: 2 },
      { label: 'z', both: 2, left: 2, right: 2 },
    ];
    const b = join({ metric: 'b_total', on: ['y'], shared, left: 10, paired: 5 });
    const some = press(`sum by (y) (${A})`, [add('divide_by', { metric: 'b_total' }, b)]);
    expect(some.text).toBe(`sum by (y) (${A}) / sum by (y) (${B})`);
    expect(some.said).toEqual(['onlyIn y a_total 1']);
    const none = join({ metric: 'b_total', on: ['y'], paired: 0 });
    expect(press(`sum by (y) (${A})`, [add('divide_by', { metric: 'b_total' }, none)]).text).toBe(
      '! noCommonValue',
    );
    // A percentile’s lines have no limit to pair by.
    expect(
      press(HQ.replace('(le)', '(le, y)'), [add('divide_by', { metric: 'b_total' })]).text,
    ).toBe(`${HQ.replace('(le)', '(le, y)')} / sum by (y) (${B})`);
  });
  const ONE = `sum by (p, y) (${A}) / on (p) group_left () sum by (p) (${B})`;
  rows('the one side of a join keeps one line for each', [
    [ONE, [{ do: 'set', step: 3, arg: { labels: ['p', 'y'] } }], '! manyToMany'],
    [ONE, [{ do: 'set', step: 3, arg: { how: 'without', labels: ['x'] } }], '! manyToMany'],
    [ONE, [{ do: 'drop', step: 3 }], '! manyToMany'],
    [ONE, [{ do: 'set', step: 4, arg: { labels: ['y'] } }], '! wouldChange'],
    [ONE, [{ do: 'set', step: 1, arg: { labels: ['p'] } }], ONE.replace('(p, y)', '(p)')],
    ['sum by (a) (g)', [add('unless', { metric: 'k' })], '! noCommonValue'],
  ]);
  it('leaves nothing out that would leave nothing', () => {
    const all = join({ metric: 'k' });
    expect(press('g', [add('unless', { metric: 'k' }, all)]).text).toBe('! wouldEmpty');
    expect(press('g', [add('unless', { metric: 'k' }, { ...all, paired: 5 })]).text).toBe(
      'g unless on (p, q) k',
    );
  });
  const eq = (label: string, value: string) => ({ label, op: '=' as const, value });
  const less = (m: string, ...filters: ReturnType<typeof eq>[]) =>
    add('unless', { metric: m, ...(filters.length === 0 ? {} : { filters }) });
  rows('nor the same metric when it holds all that is there', [
    ['g{y="u"}', [less('g')], '! wouldEmpty'],
    ['topk(3, g{y="u",a="1"})', [less('g', eq('a', '1'))], '! wouldEmpty'],
    ['g > 5', [less('g')], '! wouldEmpty'],
    ['sum by (y) (g{a="1"})', [less('g')], '! wouldEmpty'],
    ['rate(a_total{x="a"}[w])', [less('a_total')], '! wouldEmpty'],
    ['topk(3, g{y="u"})', [less('g', eq('a', '1'))], 'topk(3, g{y="u"}) unless g{a="1"}'],
    // What was there before and is gone.
    ['g offset 1d', [less('g')], 'g offset 1d unless g'],
    ['max_over_time(g[1d])', [less('g')], 'max_over_time(g[1d]) unless g'],
    [
      'label_replace(g, "z", "$1", "y", "(.*)")',
      [less('g')],
      'label_replace(g, "z", "$1", "y", "(.*)") unless g',
    ],
    // Its one line has none of their labels.
    ['absent(g)', [less('g')], '! unpaired'],
    ['max(absent(g))', [less('g')], 'max(absent(g)) unless max(g)'],
  ]);
  it('counts no partners where the query does more with its lines', () => {
    const j = join({ metric: 'k', paired: 5 });
    const said = (q: string) => press(q, [add('divide_by', { metric: 'k' }, j)]).said;
    expect(said('g')).toEqual(['leftOut k 1']);
    expect(said('topk(3, g)')).toEqual(['leftOut k 1']);
    expect(said('(g{y!="u"} and u{x="b"}) * 100')).toEqual([]);
    expect(said('label_replace(g{p="1"}, "p", "$1", "y", "(.*)")')).toEqual([]);
    expect(said('label_replace(g{p="1"}, "to", "$1", "y", "(.*)")')).toEqual(['leftOut k 1']);
  });
  it('puts one more round what is added up already', () => {
    expect(press(`sum by (y) (${A})`, [add('max', { again: true })]).text).toBe(
      `max(sum by (y) (${A}))`,
    );
    expect(press('sum(g)', [add('sum', { again: true })]).text).toBe('sum(sum(g))');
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
  rows('the limit of a bucket is a label where no percentile needs it', [
    ['sum by (le) (u)', [set(0, { labels: ['y'] })], 'sum by (y) (u)'],
    [
      'sum by (le) (rate(h_bucket[w]))',
      [set(1, { labels: ['le', 'y'] })],
      `sum by (le, y) (rate(h_bucket[w]))`,
    ],
    [
      'sum without (le) (rate(h_bucket[w]))',
      [set(1, { labels: ['le', 'y'] })],
      'sum without (le, y) (rate(h_bucket[w]))',
    ],
    [HQ, [set(1, { labels: ['y'] })], HQ.replace('(le)', '(le, y)')],
    // One that has gone already isn't put back by another press.
    [
      'histogram_quantile(0.9, sum without (le) (rate(h_bucket[w])))',
      [set(1, { labels: ['le', 'y'] })],
      'histogram_quantile(0.9, sum without (le, y) (rate(h_bucket[w])))',
    ],
  ]);
  rows('a number keeps its sign before a power', [
    ['2 ^ g', [set(0, { numbers: ['-2'] })], '(-2) ^ g'],
    ['(-2) ^ g', [set(0, { numbers: ['-3'] })], '(-3) ^ g'],
    ['2 ^ g', [set(0, { numbers: ['3'] })], '3 ^ g'],
    ['2 * g', [set(0, { numbers: ['-2'] })], '-2 * g'],
    ['g > -2', [set(0, { numbers: ['3'] })], 'g > 3'],
    ['quantile(-1, g)', [set(0, { numbers: ['0.5'] })], 'quantile(0.5, g)'],
    ['g ^ 2', [set(0, { numbers: ['-2'] })], 'g ^ -2'],
  ]);
  rows('no time is no time', [
    ['rate(a_total[5m])', [set(0, { window: '0s' })], '! wouldChange'],
    ['rate(a_total[5m])', [set(0, { window: '5m1h' })], '! wouldChange'],
    ['rate(a_total[5m])', [set(0, { window: '1h5m' })], 'rate(a_total[1h5m])'],
    ['g offset 1h', [set(0, { window: '$__range' })], '! wouldChange'],
    ['g offset 1h', [set(0, { numbers: ['2'] })], '! wouldChange'],
    ['g offset 1h', [set(0, { window: '-1h' })], 'g offset -1h'],
  ]);
  rows('two sides that pair by a label keep one line for each', [
    [
      'k / on (q) sum by (p, q) (a_total{p="1"})',
      [{ do: 'clearLabel', label: 'p' }],
      '! manyToMany',
    ],
    ['k / on (q) sum by (p, q) (a_total{p="1"})', [is('p', '2', 1)], '! manyToMany'],
    [
      'k / on (q) sum by (q) (a_total{p="1"})',
      [{ do: 'clearLabel', label: 'p' }],
      'k / on (q) sum by (q) (a_total)',
    ],
  ]);
  const AVG4 =
    '(sum(rate(h_sum[5m])) / sum(rate(h_count[5m])) / (sum(rate(h_sum[5m] offset 1d)) / sum(rate(h_count[5m] offset 1d))) - 1) * 100';
  rows('a histogram that is compared with before', [
    [AVG4, [add('histogram_quantile')], '! compared'],
    [AVG4, [add('histogram_share', { text: '1' })], '! compared'],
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
  const BOTH = J.replace('(n)', '(n, r)').replace('q, n)', 'q, n, r)');
  rows('labels that a join brings over', [
    [BOTH, [set(2, { labels: ['r'] })], J.replace('(n)', '(r)').replace('q, n)', 'q, r)')],
    [J, [set(2, { labels: ['n', 'r'] })], BOTH],
    [J, [set(2, { labels: [] })], '! wouldChange'],
    [
      'g * on (p, q) group_left (n, r) b_info',
      [set(0, { labels: ['n'] })],
      'g * on (p, q) group_left (n) b_info',
    ],
    [`sum by (n) (${BOTH})`, [set(2, { labels: ['r'] })], '! noLabel'],
  ]);
  it('says nothing of a side that was the same metric', () => {
    expect(press('g / g offset 1d', [drop(1)]).said).toEqual([]);
    expect(press('g / k', [drop(0)]).said).toEqual(['sideWent k']);
  });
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

describe('unit:prom-edit what a query means stays', () => {
  const own: Record<string, MadeMetric> = {
    ...M,
    one_total: { type: 'counter', series: 4, labels: { x: ['1'], y: ['u'] } },
    x_total: { type: 'counter', series: 4, labels: { y: ['u'] } },
    level: { type: 'gauge', series: 10, labels: L },
  };
  const go = presser(own);
  const list = (name: string, cases: readonly Row[]) => {
    it.each(cases)(`${name}: %s %j`, (before, edits, after) => {
      expect(go(before, edits).text).toBe(after);
    });
  };
  const drop = (step: number): PromEdit => ({ do: 'drop', step });
  const set = (step: number, arg: Extract<PromEdit, { do: 'set' }>['arg']): PromEdit => ({
    do: 'set',
    step,
    arg,
  });
  list('an aggregation goes round the whole', [
    ['time() - g', [add('max')], 'max(time() - g)'],
    ['1 - g', [add('max')], 'max(1 - g)'],
    ['1 - g', [add('sum')], 'sum(1 - g)'],
    ['g > 1', [add('count')], 'count(g > 1)'],
    ['time() - a_total', [add('sum')], 'sum(time() - a_total)'],
    ['topk(10, g)', [add('sum')], 'sum(topk(10, g))'],
    ['topk(10, g)', [add('max_over_time')], 'max_over_time(topk(10, g)[1h:])'],
    ['1 - sum(g)', [add('max')], '1 - max(g)'],
    ['time() - a_total', [by('y')], 'time() - avg by (y) (a_total)'],
    ['', [add('time_since'), add('max'), metric('a_total')], 'max(time() - a_total)'],
  ]);
  const S = 'rate(a_total[5m]) / scalar(sum(b_total))';
  list('a number made of series is a side', [
    [S, [is('x', '1')], 'rate(a_total{x="1"}[5m]) / scalar(sum(b_total))'],
    [S, [is('x', 'a')], 'rate(a_total{x="a"}[5m]) / scalar(sum(b_total{x="a"}))'],
    [S, [is('x', '1', 1)], '! wouldEmpty'],
    ['sum(g) / scalar(sum(one_total))', [not('x', '1')], '! wouldEmpty'],
    [
      'clamp_max(a_total, scalar(sum(b_total)))',
      [is('x', '1')],
      'clamp_max(a_total{x="1"}, scalar(sum(b_total)))',
    ],
    [S, [by('y')], 'sum by (y) (rate(a_total[5m])) / scalar(sum(b_total))'],
  ]);
  it('says where the value isn’t', () => {
    expect(go(S, [is('x', '1')]).said).toEqual(['valueOnlyIn x a_total']);
    expect(go('sum(a_total) / sum(d_total)', [not('x', '1')]).said).toEqual([
      'valueOnlyIn x a_total',
    ]);
  });
  list('Not leaves something on both sides', [
    ['sum(one_total) / sum(b_total)', [not('x', '1')], '! wouldEmpty'],
    ['sum(one_total) / sum(b_total)', [not('x', '1', 0)], '! wouldEmpty'],
    ['one_total or b_total', [not('x', '1')], 'one_total{x!="1"} or b_total{x!="1"}'],
    ['a_total / b_total', [not('x', 'a')], '! wouldEmpty'],
    ['a_total{x="a"} / b_total{x="a"}', [is('x', '1')], '! wouldEmpty'],
    ['a_total / b_total', [not('x', 'a', 0)], '! wouldEmpty'],
  ]);
  const share = 'sum(rate(a_total{x="1"}[5m])) / sum(rate(a_total[5m]))';
  list('sides with other filters on the label are asked for one by one', [
    [share, [is('x', '1')], '! oneSide'],
    [share, [is('x', 'a')], '! oneSide'],
    [share, [is('x', 'a', 0)], share.replace('="1"', '=~"1|a"')],
    [share, [is('x', '1', 0)], '! sameSides'],
    [share, [{ do: 'clearLabel', label: 'x' }], '! sameSides'],
    [share, [is('y', 'u')], 'sum(rate(a_total{x="1",y="u"}[5m])) / sum(rate(a_total{y="u"}[5m]))'],
    ['a_total unless a_total{x="a"}', [is('x', 'a')], '! oneSide'],
    ['a_total unless a_total{x="a"}', [is('x', 'a', 0)], '! wouldEmpty'],
    ['a_total unless a_total{x="a"}', [is('x', 'b')], 'a_total{x="b"} unless a_total{x="a"}'],
    ['a_total unless a_total{x="a"}', [is('x', 'b', 1)], 'a_total unless a_total{x=~"a|b"}'],
    ['a_total{x="a"} unless a_total{x="b"}', [not('x', 'c', 1)], '! wouldEmpty'],
    ['a_total{x="a"} unless a_total{x="b"}', [is('x', 'a', 1)], '! wouldEmpty'],
    ['a_total{x!="a"} / a_total{x!="a"} offset 1d', [is('x', 'a', 1)], '! wouldEmpty'],
    ['a_total{x="a"} / a_total{x="a"} offset 1d', [not('x', 'a', 1)], '! wouldEmpty'],
    // By x each line would be divided by itself.
    [share, [by('x')], '! sameSides'],
    [share, [by('y')], share.replaceAll('sum(', 'sum by (y) (')],
  ]);
  list('labels that pair stay on both sides', [
    [
      'sum by (z, y) (a_total) / on (z) group_left () sum by (z) (b_total)',
      [off('z')],
      '! unpaired',
    ],
    [
      'sum by (z, y) (a_total) / on (z) group_left () sum by (z) (b_total)',
      [off('y')],
      'sum by (z) (a_total) / on (z) group_left () sum by (z) (b_total)',
    ],
    ['sum by (p, q) (a_total) * on (p, q) group_left (n) b_info', [off('p')], '! unpaired'],
    ['sum by (y) (a_total) / on (y) b_total', [off('y')], '! unpaired'],
    ['sum by (y) (a_total) / sum by (y) (b_total)', [set(0, { labels: ['z'] })], '! unpaired'],
    ['sum by (y) (a_total) / sum by (y) (b_total)', [drop(1)], '! unpaired'],
    ['sum by (y) (a_total) / sum by (y) (b_total)', [off('y')], 'sum(a_total) / sum(b_total)'],
    [J, [set(1, { labels: ['p', 'q'] })], '! unpaired'],
  ]);
  list('a shift that compares stays', [
    ['g - g offset 1d', [add('offset')], '! hand'],
    ['g / g offset 1d', [add('offset')], '! hand'],
    ['g - g @ end()', [add('at')], '! hand'],
    ['g offset 1d - k offset 1d', [add('offset', { window: '7d' })], 'g offset 7d - k offset 7d'],
    ['max_over_time(sum(g)[1h:] offset 1d)', [add('offset')], '! hand'],
    ['max_over_time(sum(g)[1h:] offset 1d)', [add('change')], '! hand'],
    ['g - g offset 1d', [drop(0)], '! sameSides'],
    // Which lines are chosen is a matter of now: each is compared with itself of then.
    ['topk(3, g)', [add('change')], '(topk(3, g) / g offset 1d - 1) * 100'],
    ['g > 5', [add('change')], '((g > 5) / g offset 1d - 1) * 100'],
    ['count(g > 5)', [add('change')], '(count(g > 5) / count(g offset 1d > 5) - 1) * 100'],
    ['abs(topk(3, g))', [add('change')], '! hand'],
    ['g - g offset 1d', [set(0, { window: '7d' })], 'g - g offset 7d'],
    ['rate(a_total[5m]) / rate(a_total[1h])', [add('increase')], '! hand'],
    ['rate(a_total[5m]) / rate(a_total[1h])', [add('irate')], '! hand'],
    [
      'rate(a_total[5m]) / rate(b_total[5m])',
      [add('irate')],
      'irate(a_total[5m]) / irate(b_total[5m])',
    ],
    ['rate(a_total[5m]) / rate(a_total[1h])', [set(0, { window: '1h' })], '! sameSides'],
  ]);
  const AVG = 'sum(rate(h_sum[5m])) / sum(rate(h_count[5m]))';
  list('only a histogram’s own forms are read another way', [
    [
      AVG,
      [add('histogram_quantile')],
      'histogram_quantile(0.95, sum by (le) (rate(h_bucket[5m])))',
    ],
    ['sum(rate(h_bucket{le="1"}[5m])) / sum(rate(h_count[5m]))', [add('histogram_average')], AVG],
    [
      'sum(rate(h_count{x="a"}[5m])) / sum(rate(h_count[5m]))',
      [add('histogram_quantile')],
      '! hand',
    ],
    [
      'sum(rate(h_sum[5m])) / sum(rate(h_count[5m] offset 1d))',
      [add('histogram_quantile')],
      '! hand',
    ],
    ['sum(rate(h_sum[5m])) / sum(rate(h_count[1h]))', [add('histogram_quantile')], '! hand'],
    ['sum(rate(h_count[5m])) / sum(rate(h_sum[5m]))', [add('histogram_quantile')], '! hand'],
    [`avg by (y) (${HQ.replace('(le)', '(le, y)')})`, [add('histogram_average')], '! hand'],
    ['max by (y) (rate(h_count[5m]))', [add('histogram_average')], '! hand'],
    [
      'histogram_quantile(0.9, sum by (le) (increase(h_bucket[1h])))',
      [add('histogram_average')],
      'sum(increase(h_sum[1h])) / sum(increase(h_count[1h]))',
    ],
    [`topk(3, ${HQ})`, [add('histogram_rate')], 'topk(3, sum(rate(h_count[w])))'],
    [AVG, [add('histogram_share')], '! labelsUnknown'],
    [HQ, [add('histogram_share', { text: '3' })], '! wouldEmpty'],
    [AVG, [metric('a_total')], '! oneSide'],
    [AVG, [metric('g')], '! oneSide'],
    ['g unless g{y="u"}', [metric('h')], '! unpaired'],
    ['sum(rate(a_total{x="a"}[5m])) / sum(rate(a_total[5m]))', [metric('x_total')], '! sameSides'],
    [
      'sum(rate(a_total{x="a"}[5m])) / sum(rate(a_total[5m]))',
      [metric('b_total')],
      'sum(rate(b_total{x="a"}[5m])) / sum(rate(b_total[5m]))',
    ],
  ]);
  list('others', [
    ['g{y="u"}', [add('share_of', { metric: 'g' })], '! sameSides'],
    ['100 * g / k', [metric('g', 1)], '! sameSides'],
    ['g{a="1"} unless g{y="u"}', [{ do: 'clearLabel', label: 'y' }], '! sameSides'],
    ['g / scalar(max(g))', [drop(0)], '! manyToMany'],
    ['g / scalar(max(g))', [drop(1)], '! hand'],
    ['g / scalar(max(g))', [drop(2)], 'g'],
    ['abs(g / scalar(max(k)))', [{ do: 'move', step: 1, by: 1 }], '! hand'],
    [
      'clamp_max(abs(g), scalar(max(k)))',
      [{ do: 'move', step: 0, by: 1 }],
      'abs(clamp_max(g, scalar(max(k))))',
    ],
    ['g{y="u"}', [add('share_of', { metric: 'g', addUp: true })], 'sum(g{y="u"}) / sum(g) * 100'],
    [
      'g',
      [add('unless', { metric: 'g', filters: [{ label: 'y', op: '=', value: 'u' }] })],
      'g unless g{y="u"}',
    ],
    ['label_replace(u, "x", "$1", "y", "(.*)")', [is('x', 'a')], '! hand'],
    ['label_replace(u, "x", "$1", "y", "(.*)")', [is('x', 'a', 0)], '! hand'],
    // Nor taken off: lines would clash.
    ['label_replace(u{x="a"}, "x", "$1", "y", "(.*)")', [is('x', 'a')], '! hand'],
    ['label_replace(u{x="a"}, "x", "$1", "y", "(.*)")', [is('x', 'a', 0)], '! hand'],
    ['label_replace(u{x=~"a|b"}, "x", "$1", "y", "(.*)")', [is('x', 'a')], '! hand'],
    [
      'label_replace(u{x="a"}, "x", "$1", "y", "(.*)")',
      [{ do: 'clearLabel', label: 'x' }],
      '! hand',
    ],
    [
      'label_replace(u{x=~"a.*"}, "x", "$1", "y", "(.*)")',
      [{ do: 'pattern', label: 'x', how: 'matches', text: 'a.*', not: false }],
      '! hand',
    ],
    [
      'label_replace(u{x!=""}, "x", "$1", "y", "(.*)")',
      [{ do: 'pattern', label: 'x', how: 'has', text: '', not: false }],
      '! hand',
    ],
    [
      'label_replace(u{x=~"a.*"}, "x", "$1", "y", "(.*)")',
      [{ do: 'condition', label: 'x', op: '=~', value: 'a.*' }],
      '! hand',
    ],
    ['u{x="$v",y="u"}', [{ do: 'condition', label: 'x', op: '=', value: '$v' }], 'u{y="u"}'],
    ['u{x=~"a|",x!="b"}', [{ do: 'condition', label: 'x', op: '=~', value: 'a|' }], 'u{x!="b"}'],
    ['u{x="a"}', [{ do: 'condition', label: 'x', op: '!=', value: 'a' }], '! same'],
    [
      'label_replace(u, "to", "$1", "y", "(.*)")',
      [is('x', 'a')],
      'label_replace(u{x="a"}, "to", "$1", "y", "(.*)")',
    ],
  ]);

  const lent = 'a_total * on (p) group_left (n) b_info{p="1"}';
  const asked = (v: string) => lent.replace('a_total', `a_total{${v}}`);
  list('the filters of the side that isn’t written count', [
    [lent, [is('p', '2')], '! wouldEmpty'],
    [lent, [is('p', '2', 0)], '! wouldEmpty'],
    [lent, [is('p', '1', 0)], asked('p="1"')],
    // It is ticked there already.
    [lent, [is('p', '1')], 'a_total * on (p) group_left (n) b_info'],
    [lent, [not('p', '1')], '! wouldEmpty'],
    [lent, [not('p', '2')], asked('p!="2"')],
    [lent, [is('x', 'a')], asked('x="a"')],
    [asked('p="1"'), [is('p', '2')], '! wouldEmpty'],
    [asked('p=~"1|2"'), [is('p', '2', 0)], asked('p="1"')],
    [asked('p=~"1|2"'), [is('p', '1', 0)], '! wouldEmpty'],
    [
      'a_total * on (p) group_left (n) max by (p, n) (b_info{p="1"})',
      [is('p', '2')],
      '! wouldEmpty',
    ],
    [lent.replace('p="1"', 'p!="2"'), [is('p', '2')], '! wouldEmpty'],
    [lent.replace('p="1"', 'p=~"1.*"'), [is('p', '2')], '! wouldEmpty'],
    [
      lent.replace('p="1"', 'p=~"1.*"'),
      [is('p', '1')],
      asked('p="1"').replace('info{p="1"', 'info{p=~"1.*"'),
    ],
    // It may let through nothing else, and Not says nothing of what it doesn't let through.
    [lent.replace('p="1"', 'p=~"1.*"'), [not('p', '1')], '! hand'],
    [
      lent.replace('p="1"', 'p=~"1.*"'),
      [not('p', '2')],
      asked('p!="2"').replace('info{p="1"', 'info{p=~"1.*"'),
    ],
    // Nobody knows here what a variable stands for.
    [lent.replace('p="1"', 'p="$v"'), [is('p', '1')], '! hand'],
    ['a_total and b_total{p="1"}', [is('p', '2')], '! wouldEmpty'],
    ['a_total and b_total{p="1"}', [not('p', '1')], '! wouldEmpty'],
    ['a_total and b_total{p="1"}', [is('p', '1', 0)], 'a_total{p="1"} and b_total{p="1"}'],
    [
      'a_total and on (x) b_total{p="1"}',
      [is('p', '2')],
      'a_total{p="2"} and on (x) b_total{p="1"}',
    ],
    ['a_total{x=~"1|a"} and b_total', [is('x', 'a')], '! wouldEmpty'],
    [
      '(a_total and b_total{p="1"}) or u',
      [is('p', '2')],
      '(a_total and b_total{p="1"}) or u{p="2"}',
    ],
    ['sum(a_total{p="1"}) / sum(b_total{p="2"})', [by('p')], '! noCommonValue'],
    [
      'a_total unless b_total{x!="a"}',
      [not('x', 'a', 0)],
      'a_total{x!="a"} unless b_total{x!="a"}',
    ],
    [
      'a_total{x="a"} unless on (x) b_total',
      [is('x', 'b')],
      'a_total{x=~"a|b"} unless on (x) b_total',
    ],
    ['a_total{x=~"a|b"} unless on (x) b_total', [is('x', 'b')], '! wouldEmpty'],
  ]);

  const R = 'rate(a_total[5m])';
  const Q5 = 'histogram_quantile(0.95, sum by (le) (rate(h_bucket[5m])))';
  const minute = set(0, { unit: 'minute' });
  const sixty = add('times', { numbers: ['60'] });
  list('per minute goes with the rate', [
    [`${R} * 60`, [add('increase')], 'increase(a_total[1h])'],
    [`${R} * 3600`, [add('resets')], 'resets(a_total[1h])'],
    [`${R} * 60`, [add('irate')], 'irate(a_total[5m]) * 60'],
    [`60 * ${R}`, [add('increase')], 'increase(a_total[1h])'],
    [`${R} * 60 * 60`, [add('increase')], 'increase(a_total[1h])'],
    [`${R} * 61`, [add('increase')], 'increase(a_total[1h]) * 61'],
    [`${R} * 60`, [metric('g')], 'g'],
    [`${R} * 60`, [metric('b_total')], 'rate(b_total[5m]) * 60'],
    [`${R} * 60`, [metric('h')], Q5],
    [`${R} * 3600`, [drop(0)], 'a_total'],
    [`${R} * 60`, [drop(1)], R],
    [`sum by (y) (${R}) * 60`, [add('increase')], 'sum by (y) (increase(a_total[1h]))'],
    [`sum by (y) (${R} * 60)`, [add('increase')], 'sum by (y) (increase(a_total[1h]))'],
    [
      `count((sum by (y) (${R}) * 60) > 3)`,
      [add('increase')],
      'count((sum by (y) (increase(a_total[1h]))) > 3)',
    ],
    [`sum(${R}) * 60`, [add('max')], `max(${R}) * 60`],
    [`sum(${R}) * 60`, [add('count')], `count(${R})`],
    [`sum(${R}) * 60`, [set(0, { unit: 'hour' })], `sum(${R}) * 3600`],
    [`sum(${R}) * 60`, [set(0, { unit: 'second' })], `sum(${R})`],
    [`60 * ${R}`, [set(0, { unit: 'hour' })], `3600 * ${R}`],
    // Both have it, so it says nothing about a unit.
    [
      `${R} / rate(b_total[5m]) * 60`,
      [add('increase')],
      'increase(a_total[1h]) / increase(b_total[1h]) * 60',
    ],
    [
      `(${R} + rate(b_total[5m])) * 60`,
      [add('increase')],
      'increase(a_total[1h]) + increase(b_total[1h])',
    ],
    [`(${R} + rate(b_total[5m])) * 60`, [metric('level', 0)], '! hand'],
    ['g * 60', [metric('k')], 'k * 60'],
    ['', [metric('a_total'), minute, metric('g')], 'g'],
    ['', [metric('a_total'), sixty, metric('g')], 'g'],
    ['', [metric('a_total'), sixty, add('changes')], 'changes(a_total[1h])'],
    ['', [metric('a_total'), sixty, { do: 'noMetric' }], ''],
    ['rate(h_bucket[5m]) * 60', [add('histogram_quantile')], Q5],
    ['sum(rate(h_count[5m])) * 60', [add('histogram_average')], AVG],
    [
      `sum(rate(a_total{x="a"}[5m]) * 60)`,
      [add('share_of', { metric: 'a_total' })],
      'sum(rate(a_total{x="a"}[5m]) * 60) / sum(rate(a_total[w]) * 60) * 100',
    ],
    [
      `sum(${R}) * 60`,
      [add('minus_metric', { metric: 'b_total' })],
      `sum(${R}) * 60 - sum(rate(b_total[w]) * 60)`,
    ],
  ]);
  it('says that the unit went', () => {
    expect(go(`${R} * 60`, [add('increase')]).said).toEqual(['unitWent rate']);
    expect(go(`${R} * 60`, [metric('g')]).said).toEqual(['unitWent rate', 'stepWent rate']);
    expect(go(`${R} * 3600`, [drop(0)]).said).toEqual(['unitWent rate']);
    expect(go(`${R} * 60`, [metric('b_total')]).said).toEqual([]);
  });

  it.each([
    [HQ, is('y', 'u')],
    ['topk(5, g)', is('y', 'u')],
    ['quantile(0.5, g)', is('y', 'u')],
    ['1 - g', is('y', 'u')],
    ['g * 100', is('y', 'u')],
    ['100 * g / k', is('y', 'u')],
    ['time() - g', is('y', 'u')],
    ['1 - g', not('a', '2')],
    ['-g', is('y', 'u')],
    ['vector(100) * g', is('y', 'u')],
    ['sum(g) or vector(0)', is('y', 'u')],
    ['vector(1) unless on () g', is('y', 'u')],
    ['100 * sum(a_total) / sum(b_total)', is('x', 'a')],
  ])('says nothing of a number beside the series: %s', (before, edit) => {
    const e = go(before, [edit]);
    expect(e.text).not.toMatch(/^!/);
    expect(e.said).toEqual([]);
  });

  list('the reason is true', [
    ['sum(a_total) or vector(0)', [by('y')], '! hand'],
    ['vector(0) or sum(a_total)', [by('y')], '! hand'],
    ['vector(0) or a_total', [by('y')], '! hand'],
    ['sum(sum(a_total) or vector(0))', [by('y')], '! hand'],
    ['vector(1) + sum(a_total)', [by('y')], '! hand'],
    ['sum(a_total) or b_total', [by('y')], '! hand'],
    ['a_total or sum(b_total)', [by('y')], '! hand'],
    ['sum(a_total) or vector(0)', [by('no')], '! noLabel'],
    ['sum(a_total) or d_total', [by('y')], '! noLabel'],
    ['sum(a_total) or sum(b_total)', [by('y')], 'sum by (y) (a_total) or sum by (y) (b_total)'],
  ]);
});
