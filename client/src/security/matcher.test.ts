// unit:matcher, prop:matcher: a person's pattern against known answers, against the browser's own engine where that one is
// safe, and its work, which is counted.
import { describe, expect, it } from 'vitest';
import raw from '../../../wire/fixtures/logql/patterns.json?raw';
import { Matcher, matcherOf, type How } from './matcher';
import { textOf } from './plainText';

const LOTS = 1e9;
const made = (source: string, how?: How) => {
  const m = matcherOf(source, how);
  if (typeof m === 'string') throw new Error(`${m}: ${source}`);
  return m;
};
const places = (source: string, text: string, how?: How, upTo = LOTS) =>
  made(source, how)
    .places(text, upTo, LOTS, { left: LOTS })
    .map(([from, to]) => text.slice(from, to));

describe('unit:matcher', () => {
  it.each<readonly [string, string, readonly string[]]>([
    ['timeout', 'a timeout, a timeout', ['timeout', 'timeout']],
    ['took=\\d+ms', 'took=12ms took=ms took=3ms', ['took=12ms', 'took=3ms']],
    // The way that is named first, not the longest.
    ['a|ab', 'ab', ['a']],
    ['(ab|a)(c|bcd)', 'abcd', ['abc']],
    ['a+?', 'aaa', ['a', 'a', 'a']],
    ['a.*b', 'a1b2b3', ['a1b2b']],
    ['a.*?b', 'a1b2b3', ['a1b']],
    ['(a|b)*c', 'abac bc', ['abac', 'bc']],
    ['x{2,3}', 'x xx xxxxx', ['xx', 'xxx', 'xx']],
    ['x{2,3}?', 'xxxxx', ['xx', 'xx']],
    ['x{2,}', 'x xxxx', ['xxxx']],
    ['x{2}', 'xxxxx', ['xx', 'xx']],
    ['ax{0}b', 'axb ab', ['ab']],
    ['a{,2}', 'a{,2} aa', ['a{,2}']],
    ['[a-c1-]+', 'abc-1d', ['abc-1']],
    ['[]a]+', 'x]a]', [']a]']],
    ['[^]a]+', 'x]a', ['x']],
    ['[^\\w\\s]+', 'a b--c', ['--']],
    ['[[:alpha:][:digit:]]+', 'ab1_c', ['ab1', 'c']],
    ['[[:^alpha:]]+', 'ab12c', ['12']],
    ['\\x41\\x{e9}\\.\\_', 'Aé._', ['Aé._']],
    ['\\bab\\b', 'ab abc cab ab', ['ab', 'ab']],
    ['\\Bb', 'ab b', ['b']],
    ['^a|b$', 'aabb', ['a', 'b']],
    ['(?m)^a$', 'a\nb\na', ['a', 'a']],
    ['\\Aa|b\\z', 'a\na b', ['a', 'b']],
    ['a.b', 'a\nb a-b', ['a-b']],
    ['(?s)a.b', 'a\nb', ['a\nb']],
    ['(?i)error|WARN', 'Error warn', ['Error', 'warn']],
    ['a(?i)b|c(?-i)d', 'aB Ab Cd cD', ['aB', 'Cd']],
    ['(?i:a)b', 'Ab AB', ['Ab']],
    ['(?i)[^a]+', 'aAxA', ['x']],
    ['(?i)[[:^lower:]\\W]+', 'aAſ1É', ['1É']],
    // Only where it is said.
    ['(?i:a)é', 'aÉ Aé', ['Aé']],
    ['(?i:é)[^é]', 'ÉÉ éé', ['ÉÉ']],
    // A letter of three cases.
    ['(?i)[z-\\x{100}]+|[\\x{3d0}-\\x{3d2}]', 'μ1β1Β', ['μ', 'β', 'Β']],
    ['(?i)[k-l]é', 'KÉ \u212aé', ['KÉ', '\u212aé']],
    // Whole letters, also those of two units.
    ['.', '😀a', ['😀', 'a']],
    ['a(?)b', 'ab', ['ab']],
    ['[😀-😂]+', 'x😁😂', ['😁😂']],
    // Nothing is no place.
    ['a*', 'baab', ['aa']],
    ['(|a)+', 'aaa', []],
    ['\\b', 'ab', []],
  ])('%s in %j', (source, text, want) => {
    expect(places(source, text)).toEqual(want);
  });

  it('a text is only itself, whatever its length, and goes through a line once', () => {
    const at = (source: string, line: string, anyCase = false, upTo = LOTS) =>
      textOf(source, anyCase).places(line, upTo, LOTS, { left: LOTS });
    expect(at('a.*(', 'a.*( abc(')).toEqual([[0, 4]]);
    expect(at('aab', 'aaab aab')).toEqual([
      [1, 4],
      [5, 8],
    ]);
    expect(at('aa', 'aaaaa')).toEqual([
      [0, 2],
      [2, 4],
    ]);
    expect(at('ÉK😀', 'x éK😀', true)).toEqual([[2, 6]]);
    expect(at('ab', 'ab ab', false, 4)).toEqual([[0, 2]]);
    const long = `${'ab'.repeat(20_000)}!`;
    expect(at(long, `ab${long}`)).toEqual([[2, 40_003]]);
    const budget = { left: LOTS };
    textOf(`${'a'.repeat(5_000)}b`, true).places('a'.repeat(20_000), LOTS, LOTS, budget);
    expect(LOTS - budget.left).toBeLessThan(50_000);
  });

  it('what may stand around what is looked for isn’t lit', () => {
    for (const x of ['.*b.*c.*?', '(?i).*?b.*c'])
      expect(places(x, 'a b-c d', { isCore: true })).toEqual(['b-c']);
    expect(places('.*b|c.*', 'a b c d', { isCore: true })).toEqual(['b', 'c']);
    expect(places('.*', 'ab', { isCore: true })).toEqual([]);
  });

  it('letters by their number as the browser writes them, only where its patterns are read', () => {
    const own = { isBrowser: true };
    expect(places('\\u00e9\\u{1F600}|[\\u3040-\\u30ff]+', 'é😀 あア', own)).toEqual([
      'é😀',
      'あア',
    ]);
    expect(places('[\\ud83d\\ude00-\\ud83d\\ude02]', 'x😁', own)).toEqual(['😁']);
    expect([matcherOf('\\u00e9'), matcherOf('\\u00', own), matcherOf('\\u{110000}', own)]).toEqual([
      'wrong',
      'wrong',
      'wrong',
    ]);
  });

  it('behind a cut nobody knows how it goes on', () => {
    expect(places('ab', 'ab ab', {}, 4)).toEqual(['ab']);
    // It may go on, or what is better may still come, or it isn't the end.
    for (const x of ['b+', 'b', 'ab.*x|ab', 'b$', 'b\\b'])
      expect(places(x, 'ab', {}, 2)).not.toEqual([]);
    for (const x of ['b+', 'b', 'ab.*x|ab', 'b$', 'b\\b', 'b\\z'])
      expect(places(x, 'abbbx', {}, 2)).toEqual([]);
  });

  it('groups of a whole text, by number and by name; the last time counts, as at the sources', () => {
    const of = (source: string, text: string) => {
      const g = made(source).groupsOf(text, { left: LOTS });
      return g && Object.fromEntries(g);
    };
    expect(of('(?P<a>[^-]*)-(\\d)(x)?', 'web-1')).toEqual({
      0: 'web-1',
      1: 'web',
      a: 'web',
      2: '1',
    });
    expect(of('a|ab', 'ab')).toEqual({ 0: 'ab' });
    expect(of('(a|(b))*', 'ba')).toEqual({ 0: 'ba', 1: 'a', 2: 'b' });
    expect(of('b', 'ab')).toBeNull();
    expect(of('a*', '')).toEqual({ 0: '' });
  });

  it('what the sources take and refuse is the same here, or isn’t known', () => {
    const { patterns } = JSON.parse(raw) as {
      patterns: { p: string; fault?: string; go?: true }[];
    };
    const unknown: string[] = [];
    for (const { p, fault, go } of patterns) {
      const m = matcherOf(p);
      if (m === 'unknown') unknown.push(p);
      else
        expect(`${p}: ${String(m === 'wrong')}`).toBe(
          `${p}: ${String(fault !== undefined && go !== true)}`,
        );
    }
    expect(unknown.length).toBeLessThan(12);
  });

  it.each([
    [
      'wrong',
      ['(?=a)', '(?<!a)b', '(a)\\1', 'a**', '[b-a]', '\\', '(?:', '[[:no:]]', '[[:constructor:]]'],
    ],
    ['unknown', ['\\p{L}', '\\Qa\\E', '(?U)a', '\\07', `${'('.repeat(101)}${')'.repeat(101)}`]],
  ] as const)('%s', (why, all) => {
    for (const x of all) expect([x, matcherOf(x)]).toEqual([x, why]);
  });

  it('a program of 1,000 states, and a larger one is refused before it is written', () => {
    expect(made('a{1000}').size).toBe(1_001);
    const from = performance.now();
    for (const x of [
      'a{999}b{2}',
      '(a?){400}b',
      '(((((((a){10}){10}){10}){10}){10}){10}){10}',
      `${'('.repeat(90)}${'){1000}'.repeat(90)}`,
      'a'.repeat(200_000),
      '(a|'.repeat(60_000),
    ])
      expect(matcherOf(x)).toBe('unknown');
    expect(performance.now() - from).toBeLessThan(500);
  });

  it('what once froze the tab costs its letters times its states', () => {
    for (const [source, letters] of [
      ['(a+)+$', 'a'],
      ['(\\w+\\s?)+:', 'a'],
      ['(\\w+\\s?)+:', 'ab '],
      ['[^e]*E[^e]*E[^e]*E[^e]*E[^e]*Ex', 'E'],
      ['([^a]*A){10}b', 'A'],
      ['\\w+\\w{900}:', 'a'],
      ['[0-9a-f]+[0-9a-f]{32}:', '0af3'],
      ['(a|a)*b', 'a'],
      ['(a|aa)+$', 'a'],
      ['(a?){20}a{20}', 'a'],
      ['a*a*a*b', 'a'],
      ['(a|a)'.repeat(40), 'a'],
      ['took.*\\d+ms', 'took 1'],
    ] as const) {
      const m = made(source);
      const text = `${letters.repeat(2_000 / letters.length)}!`;
      const budget = { left: LOTS };
      m.isIn(text, budget);
      // Each state is come to from two others at the most, and then looked at.
      expect(LOTS - budget.left).toBeLessThan(4 * m.size * text.length);
    }
  });

  it('a budget ends the work', () => {
    const budget = { left: 1_000 };
    expect(made('(a+)+b').isIn('a'.repeat(100_000), budget)).toBe(false);
    expect(budget.left).toBeLessThan(0);
    expect(budget.left).toBeGreaterThan(-100);
  });

  it('a step is a bounded piece of work, also for letters beyond ASCII in a large class', () => {
    const many = Array.from({ length: 1_900 }, (_, i) => String.fromCodePoint(0x4e00 + 2 * i)).join(
      '',
    );
    const line = '\u3042\u3044\u3046\u30a2'.repeat(500);
    for (const source of [
      `(?i)[^${many}]{900}y`,
      `(?i)(${`[^${many.slice(0, 300)}]+`.repeat(5)}){50}y`,
    ]) {
      const m = made(source);
      const budget = { left: 2_000_000 };
      const from = performance.now();
      while (budget.left > 0) m.isIn(line, budget);
      // Some 20 ms on a quiet machine; it was 12 s.
      expect(performance.now() - from).toBeLessThan(400);
    }
  });

  it('a matcher goes on for as long as the page lives', () => {
    for (const source of ['(a+)+b', '\\w+-\\d+$', '(a*)*b']) {
      // It counts the places it was at, up to here.
      const m = new Matcher(source, {}, 7);
      for (let i = 0; i < 50; i++) {
        expect(m.isIn('aaa-aab-12', { left: LOTS })).toBe(true);
        expect(m.isIn('aaa-a', { left: LOTS })).toBe(false);
      }
    }
  });

  it('40 lines of 2,000 letters are done soon', () => {
    const line = 'ts=2027-01-01T10:00:00.1Z msg="retrying charge" took=281ms status=502 '.repeat(
      29,
    );
    const from = performance.now();
    for (const x of ['(?i)(error|warn|failed)', 'took=\\d+ms', '\\w+\\s\\d+ms', 'a.*timeout.*b'])
      for (let i = 0; i < 40; i++) made(x).places(line, LOTS, 40, { left: LOTS });
    // Some 12 ms on a quiet machine.
    expect(performance.now() - from).toBeLessThan(600);
  });
});

describe('prop:matcher', () => {
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const pick = (all: string): string => {
    const each = all.split(' ');
    return each[rnd(each.length)] ?? '';
  };
  const ATOMS =
    'a b A 1 . \\u00e9 \\w \\d \\s \\W \\S \\D [ab] [^a] [a-c1] [^\\w] [\\d-] \\b \\B ^ $ \\. \\n é [^é] \\x41 |';
  const pattern = (deep: number): string =>
    Array.from({ length: 1 + rnd(4) }, () => {
      const isGroup = deep > 0 && rnd(3) === 0;
      const x = isGroup ? `${pick('( (?:')}${pattern(deep - 1)})` : pick(ATOMS);
      // The browser repeats neither a place nor nothing.
      const canRepeat = !['\\b', '\\B', '^', '$', '|'].includes(x) && rnd(3) === 0;
      return canRepeat ? x + pick('* + ? *? +? ?? {2} {1,2} {0,2}? {2,}') : x;
    }).join('');
  const text = () =>
    Array.from({ length: rnd(9) }, () => pick('a b A 1 . - é c \n \u00a0 \u2028 😀')).join('');

  it('the same as the browser on small patterns and texts', () => {
    let placed = 0;
    for (let i = 0; i < 20_000; i++) {
      const source = pattern(2);
      const x = text();
      const m = made(source, { isBrowser: true });
      const said = `${source} in ${JSON.stringify(x)}`;
      expect(`${said}: ${String(m.isIn(x, { left: LOTS }))}`).toBe(
        `${said}: ${String(new RegExp(source, 'u').test(x))}`,
      );
      // Of a repeat of what may be empty the two name another way first.
      if (/\)[*+?{]/.test(source)) continue;
      const theirs = [...x.matchAll(new RegExp(source, 'gu'))].map(([y]) => y).filter(Boolean);
      expect([said, places(source, x, { isBrowser: true })]).toEqual([said, theirs]);
      placed += theirs.length;
    }
    expect(placed).toBeGreaterThan(5_000);
  });
});
