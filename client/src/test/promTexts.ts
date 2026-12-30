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
  h: { type: 'histogram', series: 96, labels: L },
  b_info: { type: 'gauge', series: 4, labels: { p: ['1', '2'], q: ['1', '2'], n: ['n1', 'n2'] } },
};
const NAMES = ['a_total', 'b_total', 'g', 'k', 'h_bucket'];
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
