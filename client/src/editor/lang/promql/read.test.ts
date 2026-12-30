/** `unit:prom-read`: what each construct reads as, with its places (T09 §4.9). */
import { describe, expect, it } from 'vitest';
import { SHAPES } from '../../../test/promShapes';
import { childrenOf, readProm, type PromNode } from './read';

/** A tree in one line: `sum by(a)[rate(5m)[m{x="a"}]]`. */
function tell(text: string, n: PromNode | null): string {
  if (n === null) return '-';
  const at = (s: { from: number; to: number } | null) =>
    s === null ? '' : text.slice(s.from, s.to);
  const hand = n.byHand ? '!' : '';
  const kids = childrenOf(n)
    .map((c) => tell(text, c))
    .join(', ');
  switch (n.kind) {
    case 'number':
      return `#${n.text}`;
    case 'hand':
      return `hand:${n.why}[${kids}]`;
    case 'selector':
      return `${hand}${n.metric ?? '*'}{${n.matchers.map((m) => m.label + m.op + (m.values?.join('/') ?? '~')).join(' ')}}${[n.window, n.offset, n.at].map(at).join('')}`;
    case 'range':
      return `${hand}${n.fn}(${at(n.window)}${n.sub === null ? '' : `:${at(n.sub.step)}${at(n.sub.mods)}`})[${kids}]`;
    case 'aggregate':
      return `${hand}${n.fn}${n.grouping === null ? '' : ` ${n.grouping.how}(${n.grouping.names.join(' ')})`}[${kids}]`;
    case 'call':
      return `${hand}${n.fn}[${kids}]`;
    case 'binary': {
      const words = n.match === null ? '' : ` ${n.match.how}(${n.match.names.join(' ')})`;
      const group =
        n.group === null ? '' : ` ${n.group.many}(${n.group.labels?.names.join(' ') ?? ''})`;
      return `${hand}${n.fn}${n.bool === null ? '' : ' bool'}${words}${group}[${kids}]`;
    }
  }
}

describe('unit:prom-read', () => {
  it.each([
    ['m', 'm{}'],
    ['{"a.b"}', 'a.b{}'],
    ['{"a.b", x="1"}', 'a.b{x=1}'],
    ['{__name__="a.b"}', 'a.b{__name__=a.b}'],
    ['{__name__=~"a|b"}', '*{__name__=~a/b}'],
    ['{job="a"}', '*{job=a}'],
    ['m{x!="a",y=~"a|b\\\\.c",z!~`d|e`}', 'm{x!=a y=~a/b.c z!~d/e}'],
    ['m{x=~".*a.*",y="$v",z=""}', 'm{x=~~ y=~ z=}'],
    ['m{"k.l"="a"}', 'm{k.l=a}'],
    ['rate(m[5m])', 'rate(5m)[m{}[5m]]'],
    [
      'rate(m[$__rate_interval] offset 1d)',
      'rate($__rate_interval)[m{}[$__rate_interval]offset 1d]',
    ],
    ['m offset -5m @ end()', 'm{}offset -5m@ end()'],
    ['m @ 1700000000', 'm{}@ 1700000000'],
    ['rate(m[$w])', '!rate($w)[m{}[$w]]'],
    ['sum by ($l) (m)', '!sum by($l)[m{}]'],
    ['topk($n, m)', '!topk[hand:variable[], m{}]'],
    ['m > $limit', '>[m{}, hand:variable[]]'],
    ['$m{x="a"}', '!*{x=a}'],
    ['max_over_time((a / b)[1h:1m] offset 5m)', 'max_over_time(1h:1m offset 5m)[/[a{}, b{}]]'],
    ['max_over_time(a[1h:])', 'max_over_time(1h:)[a{}]'],
    ['quantile_over_time(0.9, m[1h])', 'quantile_over_time(1h)[#0.9, m{}[1h]]'],
    ['predict_linear(m[1h], 4*3600)', 'predict_linear(1h)[m{}[1h], *[#4, #3600]]'],
    ['SUM(m) BY (a, b)', 'sum by(a b)[m{}]'],
    ['topk by (a) (3, m)', 'topk by(a)[#3, m{}]'],
    ['count_values("v", m)', 'count_values[#"v", m{}]'],
    ['label_replace(m, "a", "$1", "b", "(.*)")', 'label_replace[m{}, #"a", #"$1", #"b", #"(.*)"]'],
    ['time() - m', '-[time[], m{}]'],
    ['-m', 'hand:minus[m{}]'],
    ['a > bool 5', '> bool[a{}, #5]'],
    ['a * on (p, q) group_left (n) b', '* on(p q) left(n)[a{}, b{}]'],
    ['a / ignoring (r) group_right b', '/ ignoring(r) right()[a{}, b{}]'],
    ['a + b * c ^ d ^ e', '+[a{}, *[b{}, ^[c{}, ^[d{}, e{}]]]]'],
    ['a or b and c unless d', 'or[a{}, unless[and[b{}, c{}], d{}]]'],
    // A shift belongs to what stands directly before it.
    ['a / b offset 1d', '/[a{}, b{}offset 1d]'],
    ['a / b offset 1d * c @ end()', '*[/[a{}, b{}offset 1d], c{}@ end()]'],
    ['-a offset 1d', 'hand:minus[a{}offset 1d]'],
    ['a - (b / c offset 1d) offset 2d', '-[a{}, hand:other[/[b{}, c{}offset 1d]]]'],
    ['rate(m)', 'hand:other[m{}]'],
    ['sum(a) offset 5m', 'hand:other[sum[a{}]]'],
    ['m smoothed', 'hand:other[m{}]'],
    ['sum(a, b)', 'hand:other[a{}, b{}]'],
    ['42', '#42'],
    ['# only a note', '-'],
    ['', '-'],
  ])('%s', (text, tree) => {
    const r = readProm(text);
    expect(r.error).toBeNull();
    expect(tell(text, r.root)).toBe(tree);
  });

  it.each([
    ['sum(rate(m[5m])', { from: 14, to: 15 }, ')'],
    ['m{x="a"', { from: 6, to: 7 }, '}'],
    ['rate(m[5m', { from: 8, to: 9 }, '])'],
    ['m{x="a', { from: 4, to: 6 }, null],
    ['rate(m[5m]))', { from: 11, to: 12 }, null],
    ['sum by (a (m)', { from: 10, to: 11 }, null],
  ])('says where %s breaks, and what would close it', (text, error, closing) => {
    const r = readProm(text);
    expect(r.root).toBeNull();
    expect(r.error).toEqual(error);
    expect(r.closing).toBe(closing);
  });

  it('lists the steps from the inside out, and the sides they stand in', () => {
    const text = 'topk(3, sum by (a) (rate(m[5m] offset 1d)) / on (a) abs(k) > 2)';
    const steps = readProm(text).steps.map((s) => [s.fn, ...s.sides].join(' '));
    expect(steps).toEqual(['offset left', 'rate left', 'sum left', 'abs right', '/', '>', 'topk']);
  });

  it('marks what is written by hand, and keeps the selectors in it', () => {
    const r = readProm('label_replace(rate(m[$w]) + sum by ($l) (k), "a", "$1", "b", "c")');
    expect(r.steps.map((s) => s.fn + (s.byHand ? '!' : ''))).toEqual([
      'rate!',
      'sum!',
      '+',
      'label_replace',
    ]);
    expect(r.selectors.map((s) => s.metric)).toEqual(['m', 'k']);
  });

  it('takes a query apart no further than makes sense', () => {
    const deep = `${'abs('.repeat(300)}m${')'.repeat(300)}`;
    expect(readProm(deep).root?.kind).toBe('hand');
    expect(readProm('('.repeat(20_000)).root).toBeNull();
  });

  it.each(SHAPES)('reads a query of a board: %s', (text) => {
    const r = readProm(text);
    expect(r.error).toBeNull();
    expect(r.root).not.toBeNull();
    expect(r.steps.length + r.selectors.length).toBeGreaterThan(0);
  });
});
