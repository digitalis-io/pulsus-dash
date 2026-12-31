/** Made-up PromQL for property tests: queries with every construct, in any spacing, and texts that are none. */
import type { FnId } from '../editor/lang/promql/functions';
import { FN_IDS } from '../editor/lang/promql/functions';
import type { PromEdit } from '../editor/lang/promql/edit';
import type { MadeMetric } from './promFacts';

type Random = () => number;
export const pick = <T>(r: Random, from: readonly T[]): T =>
  from[Math.floor(r() * from.length)] as T;

const L = { p: ['1', '2'], q: ['1', '2'], x: ['a', 'b', 'c'], y: ['u', 'v'] };
export const METRICS: Readonly<Record<string, MadeMetric>> = {
  a_total: { type: 'counter', series: 24, labels: L },
  b_total: { type: 'counter', series: 24, labels: L },
  g: { type: 'gauge', series: 24, labels: L },
  k: { type: 'gauge', series: 100, labels: L },
  // It has one value of x only.
  one_total: { type: 'counter', series: 8, labels: { ...L, x: ['a'] } },
  h: { type: 'histogram', series: 96, labels: L },
  // One value of n for each pair of p and q, or the database refuses the joins.
  b_info: { type: 'gauge', series: 4, labels: { p: ['1', '2'], q: ['1', '2'], n: ['n1'] } },
  // It lends n too, but is not 1, and has two series for each pair.
  s: {
    type: 'gauge',
    series: 8,
    labels: { p: ['1', '2'], q: ['1', '2'], z: ['1', '2'], n: ['n1'] },
  },
};
const NAMES = ['a_total', 'b_total', 'g', 'k', 'h_bucket', 'one_total'];
const LABELS = Object.keys(L) as (keyof typeof L)[];

/** `clean`: single spaces and no comments. */
export function anyQuery(r: Random, clean = false): string {
  const gap = () => (clean || r() < 0.85 ? '' : pick(r, [' ', '  ', '\n', ' # it is "so" (\n']));
  const space = () => gap() || ' ';
  const labels = () => {
    const out = LABELS.filter(() => r() < 0.4);
    return `(${gap()}${(out.length === 0 ? ['p' as const] : out).join(`,${gap() || ' '}`)}${gap()})`;
  };
  const matcher = () => {
    const l = pick(r, LABELS);
    const v = L[l];
    return pick(r, [
      `${l}="${pick(r, v)}"`,
      `${l}!="${pick(r, v)}"`,
      `${l}=~"${v.slice(0, 2).join('|')}"`,
      `${l}!~'${pick(r, v)}'`,
      `${l}=~"${pick(r, v)}.*"`,
      `${l}!=""`,
    ]);
  };
  const braces = () => {
    const n = Math.floor(r() * 3);
    if (n === 0) return '';
    return `{${Array.from({ length: n }, () => gap() + matcher() + gap()).join(',')}}`;
  };
  const mods = () => (r() < 0.12 ? pick(r, [' offset 5m', ' @ end()', ' offset 1m @ 3000']) : '');
  const vector = () => pick(r, NAMES) + gap() + braces();
  const windowed = () => `${vector()}[${pick(r, ['5m', '10m', '$__rate_interval'])}]${mods()}`;
  const inBrackets = (s: string) => (r() < 0.15 ? `(${gap()}${s}${gap()})` : s);
  const query = (depth: number): string => {
    if (depth === 0) {
      return r() < 0.5
        ? vector() + mods()
        : `${pick(r, ['rate', 'increase', 'max_over_time', 'changes'])}(${gap()}${windowed()}${gap()})`;
    }
    const inner = () => gap() + inBrackets(query(depth - 1)) + gap();
    // A sign or a window needs brackets round anything with signs.
    const tight = () => {
      const q = query(depth - 1);
      return /^\w+\([^()]*\)$|^\w+$/.test(q) ? q : `(${q})`;
    };
    return pick(r, [
      () => {
        const op = pick(r, ['sum', 'avg', 'max', 'min', 'count']);
        const clause = `${pick(r, ['by', 'by', 'by', 'without'])} ${labels()}`;
        return pick(r, [
          () => `${op}(${inner()})`,
          () => `${op} ${clause} (${inner()})`,
          () => `${op}(${inner()}) ${clause}`,
        ])();
      },
      () => `topk(3,${inner()})`,
      () => `quantile by ${labels()} (0.9,${inner()})`,
      () => `${pick(r, ['abs', 'ceil', 'hour', 'sort'])}(${inner()})`,
      () => `clamp_max(${inner()}, 5)`,
      () => `label_replace(${inner()}, "to", "$1", "p", "(.*)")`,
      () => `max_over_time(${tight()}[10m:1m])`,
      () => `${tight()}${space()}${pick(r, ['*', '/', '+', '>', '^', '=='])}${space()}2`,
      () => `1 - ${tight()}`,
      () => `-${tight()}`,
      () => `${tight()} ${pick(r, ['/', '*', '+', '-', '>'])}${space()}${tight()}`,
      () => `${tight()} / on ${labels()} ${tight()}`,
      () => `${tight()} ${pick(r, ['and', 'or', 'unless'])} ${tight()}`,
      () => `${tight()} * on (p, q) group_left (n) max by (p, q, n) (b_info)`,
      () => `histogram_quantile(0.9, sum by (le, p) (rate(h_bucket${braces()}[5m])))`,
    ])();
  };
  return gap() + query(Math.floor(r() * 4)) + (clean || r() < 0.9 ? '' : ' # end');
}

/**
 * A formula that means something as it stands, of the kinds whose sides an edit can easily make the same, unpaired or
 * empty: shares, changes, ages, averages, joins.
 */
export function anyFormula(r: Random): string {
  const counter = () => pick(r, ['a_total', 'b_total', 'one_total']);
  const gauge = () => pick(r, ['g', 'k']);
  const filter = () => pick(r, ['', '', '{x="a"}', '{x=~"a|b"}', '{y!="u"}', '{p="1"}']);
  const lender = () => pick(r, ['', '{p="1"}', '{p!="2"}', '{p=~"1.*"}', '{q="2"}']);
  const window = () => pick(r, ['5m', '10m', '$__rate_interval']);
  const by = pick(r, ['', '', ' by (p) ', ' by (p, y) ', ' by (x) ']);
  const word = pick(r, ['sum', 'sum', 'avg', 'max']);
  const [m, n, w] = [counter(), counter(), window()];
  const [f, e] = [filter(), filter()];
  const query = pick<() => string>(r, [
    () => `${word}${by}(rate(${m}${f}[${w}])) / ${word}${by}(rate(${n}${e}[${w}]))`,
    () => `sum${by}(rate(${m}${f}[${w}])) / sum${by}(rate(${m}[${w}]))`,
    () => `rate(${m}${f}[${w}]) / rate(${n}${f}[${w}])`,
    () => `rate(${m}[5m]) / rate(${m}[10m])`,
    () => `rate(${m}${f}[${w}]) / scalar(sum(rate(${n}${e}[${w}])))`,
    () => `${gauge()}${f} / scalar(max(${gauge()}${e}))`,
    () => `clamp_max(${gauge()}, scalar(avg(${gauge()}${e})))`,
    () => `g${f} - g${f} offset 5m`,
    () => `${word}${by}(k) / ${word}${by}(k offset 10m)`,
    () => `time() - ${gauge()}${f}`,
    () => `time() - ${m}${f}`,
    () => `1 - ${gauge()}${f}`,
    () => `1 - ${word}${by}(rate(${m}${f}[${w}])) / ${word}${by}(rate(${n}[${w}]))`,
    () => `${gauge()}${f} * 2`,
    () => `sum${by}(rate(h_sum${f}[${w}])) / sum${by}(rate(h_count${f}[${w}]))`,
    () => `sum${by}(rate(h_count${f}[${w}])) / sum${by}(rate(h_count[${w}]))`,
    () => `sum${by}(rate(h_sum[${w}])) / sum${by}(rate(h_count[${w}] offset 5m))`,
    () => `sum${by}(rate(h_bucket{le="1"}[${w}])) / sum${by}(rate(h_count[${w}]))`,
    () => `avg by (y) (histogram_quantile(0.9, sum by (le, y, p) (rate(h_bucket${f}[${w}]))))`,
    () => `histogram_quantile(0.9, sum by (le, p) (rate(h_bucket${f}[${w}])))`,
    () =>
      `sum by (p, y) (rate(${m}${f}[${w}])) / on (p) group_left () sum by (p) (rate(${n}[${w}]))`,
    () => `sum by (y) (rate(${m}${f}[${w}])) / on () group_left () sum(rate(${n}[${w}]))`,
    () => `rate(${m}${f}[${w}]) * on (p, q) group_left (n) max by (p, q, n) (b_info${lender()})`,
    () =>
      `sum by (p, q) (rate(${m}${f}[${w}])) * on (p, q) group_left (n) max by (p, q, n) (b_info${lender()})`,
    () => `${gauge()}${f} * on (p, q) group_left (n) max by (p, q, n) (b_info${lender()})`,
    () => `${gauge()}${f} and ${gauge()}${pick(r, ['{x="b"}', '{p="1"}', '{y!="u"}'])}`,
    () => `(g${f} and k{p="1"}) or rate(${m}${e}[${w}])`,
    () => `sum${by}(g${f}) or vector(0)`,
    () => `sum(${m}${f}) / sum(${n}{x="b"})`,
    () => `100 * ${gauge()}${f} / k`,
    () => `label_replace(${gauge()}${f}, "x", "$1", "p", "(.*)")`,
    () => `max_over_time(sum${by}(k${f})[10m:] offset 5m)`,
    () => `k${f} unless k{x="b"}`,
  ])();
  return pick(r, [query, query, query, `(${query}) * 100`, `topk(3, ${query})`, `abs(${query})`]);
}

/** A histogram's average or share, or another formula with one side: what a change since before is put round. */
export function anyCompared(r: Random): string {
  const by = pick(r, ['', ' by (p) ', ' by (p, y) ']);
  const filter = pick(r, ['', 'x="a"', 'y!="u"']);
  const window = pick(r, ['5m', '10m', '$__rate_interval']);
  const fn = pick(r, ['rate', 'rate', 'increase']);
  const side = (part: string, more = '') => {
    const own = [filter, more].filter((x) => x !== '').join(',');
    const inner = `${fn}(h_${part}${own === '' ? '' : `{${own}}`}[${window}])`;
    return isAdded ? `sum${by}(${inner})` : inner;
  };
  const isAdded = r() < 0.8;
  return pick<() => string>(r, [
    () => `${side('sum')} / ${side('count')}`,
    () => `${side('bucket', `le="${pick(r, ['1', '5'])}"`)} / ${side('count')}`,
    () => `abs(${side('sum')} / ${side('count')})`,
    () => `(${side('sum')} / ${side('count')}) * 100`,
    () => side('count'),
  ])();
}

/** A rate in another unit, `[per minute or hour, the same each second]`: what says the unit belongs to the rate. */
export function anyUnit(r: Random): readonly [string, string] {
  const filter = pick(r, ['', '{x="a"}', '{y!="u"}']);
  const metric = pick(r, ['a_total', 'b_total', 'h_count', 'h_bucket']);
  const rate = `${pick(r, ['rate', 'irate'])}(${metric}${filter}[5m])`;
  const by = pick(r, ['', ' by (y) ', ' by (le, p) ']);
  const times = pick(r, ['60', '3600']);
  return pick<() => readonly [string, string]>(r, [
    () => [`${rate} * ${times}`, rate],
    () => [`${times} * ${rate}`, rate],
    () => [`sum${by}(${rate} * ${times})`, `sum${by}(${rate})`],
    () => [`sum${by}(${rate}) * ${times}`, `sum${by}(${rate})`],
    () => [`topk(3, sum${by}(${rate}) * ${times})`, `topk(3, sum${by}(${rate}))`],
  ])();
}

/** Any text at all, often a query with something wrong. */
export function anyText(r: Random): string {
  const pieces = [
    '(',
    ')',
    '{',
    '}',
    '[',
    ']',
    '"',
    "'",
    '`',
    '#',
    '\n',
    ' ',
    ',',
    '=',
    '$x',
    '${y}',
    '$__range',
    'by',
    'on',
    '5m',
    '-',
    'offset',
    '@',
    '\\',
    'é',
    ':',
    'rate',
    'a',
    '0',
  ];
  if (r() < 0.4)
    return Array.from({ length: Math.floor(r() * 25) }, () => pick(r, pieces)).join('');
  let q = anyQuery(r);
  for (let n = Math.floor(r() * 3); n >= 0; n--) {
    const at = Math.floor(r() * q.length);
    q = q.slice(0, at) + (r() < 0.5 ? pick(r, pieces) : '') + q.slice(at + Math.floor(r() * 4));
  }
  return q;
}

/** A press as the lists offer it on a formula. */
export function anyPress(r: Random, selectors: number, steps: number): PromEdit {
  const label = pick(r, LABELS);
  const value = pick(r, L[label]);
  const at = r() < 0.3 ? { at: Math.floor(r() * selectors) } : {};
  const step = Math.floor(r() * steps);
  const fn = pick(
    r,
    FN_IDS.filter((f) => !/^(?:label_|absent|sgn|count_values)/.test(f)),
  );
  return pick<() => PromEdit>(r, [
    () => ({ do: 'value', label, value, not: false, ...at }),
    () => ({ do: 'value', label, value, not: true, ...at }),
    () => ({ do: 'clearLabel', label }),
    () => ({ do: 'group', label, on: true }),
    () => ({ do: 'group', label, on: false }),
    () => ({ do: 'group', label, on: true, oneForAll: true, ...at }),
    () => ({ do: 'metric', name: pick(r, ['a_total', 'b_total', 'g', 'h']), ...at }),
    () => ({ do: 'add', fn: pick(r, ['max', 'min', 'sum', 'avg', 'count', 'stddev']) }),
    () => ({ do: 'add', fn: pick(r, ['offset', 'at', 'change', 'increase', 'irate']) }),
    () => ({
      do: 'add',
      fn: pick(r, ['histogram_quantile', 'histogram_average', 'histogram_rate']),
    }),
    () => ({ do: 'add', fn }),
    () => ({
      do: 'add',
      fn: pick(r, ['share_of', 'divide_by', 'minus_metric']),
      arg: { metric: pick(r, ['a_total', 'g']) },
    }),
    () => ({ do: 'drop', step }),
    () => ({ do: 'move', step, by: r() < 0.5 ? 1 : -1 }),
    () => ({
      do: 'set',
      step,
      arg: pick(r, [{ window: '5m' }, { window: '10m' }, { labels: ['y'] }]),
    }),
  ])();
}

/** Any press on a query with so many selectors and steps. */
export function anyEdit(r: Random, selectors: number, steps: number): PromEdit {
  const label = pick(r, LABELS);
  const value = pick(r, L[label]);
  const at = r() < 0.2 && selectors > 0 ? { at: Math.floor(r() * selectors) } : {};
  const step = Math.floor(r() * Math.max(1, steps));
  return pick<() => PromEdit>(r, [
    () => ({ do: 'value', label, value, not: r() < 0.3, ...at }),
    () => ({ do: 'value', label, value, not: false }),
    () => ({
      do: 'pattern',
      label,
      how: pick(r, ['contains', 'starts', 'ends', 'has', 'hasNot']),
      text: 'a.',
      not: r() < 0.3,
      ...at,
    }),
    () => ({ do: 'clearLabel', label }),
    () => ({ do: 'group', label, on: true }),
    () => ({ do: 'group', label, on: true }),
    () => ({ do: 'group', label, on: true, oneForAll: true }),
    () => ({ do: 'group', label, on: false }),
    () => ({ do: 'metric', name: pick(r, ['a_total', 'g', 'k', 'h', 'b_total']), ...at }),
    () => ({ do: 'noMetric' }),
    () => ({
      do: 'add',
      fn: pick(
        r,
        FN_IDS.filter((f: FnId) => !['label_replace', 'label_join'].includes(f)),
      ),
    }),
    () => ({ do: 'add', fn: pick(r, FN_IDS), arg: { labels: ['p'] } }),
    () => ({ do: 'drop', step }),
    () => ({ do: 'move', step, by: r() < 0.5 ? 1 : -1 }),
    () => ({
      do: 'set',
      step,
      arg: pick(r, [
        { window: '7m' },
        { labels: ['y'] },
        { numbers: ['7'] },
        { unit: 'minute' },
        { bool: true },
      ]),
    }),
  ])();
}
