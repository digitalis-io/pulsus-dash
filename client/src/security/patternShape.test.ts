// unit:pattern-shape: which patterns of a person the browser may run, told from their shape.
import { describe, expect, it } from 'vitest';
import { canTry, plainTexts } from './patternShape';

// Each froze the tab once, past a guess of its cost.
const FREEZING = [
  // Large and small letters.
  '[^e]*E[^e]*E[^e]*E[^e]*E[^e]*Ex',
  '([^a]*A){10}b',
  // Counts.
  '\\w+\\w{900}:',
  '\\w+\\w{32}:',
  '[0-9a-f]+[0-9a-f]{32}:',
  // Groups that were written out.
  '(((((((a){10}){10}){10}){10}){10}){10}){10}',
  `${'('.repeat(300)}a${'){10}'.repeat(300)}`,
  '(a+)+$',
  '(\\w+\\s?)+:',
  '(a|a)*b',
  '(a|aa)+$',
  '(a?){20}a{20}',
  'a*a*a*b',
  '(a|a)'.repeat(40),
  '(?=a)b',
  '(a)\\1',
];
const NOT_KNOWN = ['\\p{L}+', '[[:alpha:]]+', 'a**', 'a*+', '(', ')', 'a)', '[a', '\\', '((a)b)'];

describe('unit:pattern-shape', () => {
  it.each([...FREEZING, ...NOT_KNOWN])('%s is never run', (source) => {
    expect(plainTexts(source)).toBeNull();
    expect(canTry(source, 'a')).toBe(false);
  });

  it.each<readonly [string, string, boolean]>([
    ['timeout', 'timeout', false],
    ['a|b|c\\.d', 'a|b|c\\.d', false],
    ['(a|b)', 'a|b', false],
    ['(?:time out|hang)', 'time out|hang', false],
    ['(?i)(error|warn)', 'error|warn', true],
    // What may stand before and after it isn't what is looked for.
    ['(?i).*error.*', 'error', true],
    ['.*?(a|b).*?', 'a|b', false],
  ])('%s is texts alone', (source, want, anyCase) => {
    expect(plainTexts(source)).toEqual({ source: want, anyCase });
  });

  it.each([
    ['took=\\d+ms'],
    ['a.b'],
    ['a?'],
    ['^a'],
    ['a$'],
    ['(a|b)c'],
    ['(a)(b)'],
    ['a||b'],
    ['a|'],
    ['.*'],
    ['x\\.*'],
    ['a\\d'],
    ['(a\\)'],
    [''],
    ['a'.repeat(1_001)],
  ])('%s is more than texts', (source) => {
    expect(plainTexts(source)).toBeNull();
  });

  it.each([
    ['web-.*', true],
    ['web|api', true],
    ['(web|api)-\\d+', true],
    ['(.*)-[^-]*', true],
    ['(?<a>[^-]*).*', true],
    ['.*?\\.local', true],
    ['10\\.0\\.[0-9a-f]+', true],
    // Three repeats; one on a group; a count; a choice that isn't of texts alone.
    ['.*a.*b.*', false],
    ['(ab)+', false],
    ['(ab)?c', false],
    ['a{2}', false],
    ['(a*|b)c', false],
    ['a*|b', false],
  ])('%s on a label’s value: %s', (source, want) => {
    expect(canTry(source, 'web-1')).toBe(want);
  });

  it('neither a long value nor a long pattern', () => {
    expect(canTry('a.*', 'a'.repeat(1_000))).toBe(true);
    expect(canTry('a.*', 'a'.repeat(1_001))).toBe(false);
    expect(canTry('a'.repeat(1_001), 'a')).toBe(false);
    // Each may be, and all of it together may not.
    expect(canTry(`.*.*${'a'.repeat(900)}b`, 'a'.repeat(1_000))).toBe(false);
  });

  it('the check itself is done at once, whatever the pattern', () => {
    const from = performance.now();
    for (const x of [
      '(',
      '(a',
      '[',
      '[a',
      '\\',
      '.*',
      '(a|',
      '|',
      '(?<a',
      'a{9}',
      '(((a){10}){10})',
    ])
      for (const n of [1_000, 200_000]) {
        const source = x.repeat(n / x.length);
        plainTexts(source);
        canTry(source, 'a');
      }
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it('made-up patterns that may run are done soon on long runs, in capitals too', () => {
    let seed = 7;
    const pick = <T>(all: readonly T[]): T => {
      seed = (seed * 48_271) % 2_147_483_647;
      return all[seed % all.length] as T;
    };
    const ATOMS = ['a', 'A', 'e', '.', '\\w', '\\d', '[^e]', '[^A]', '[aA]', '\\.', '-'];
    const PIECES = ['(a|a)', '(a|aa|A)', '(a*)', '([^a]*A)', '{9}', '(?:E|e)', 'aaaaaaaa', '|'];
    const VALUES = ['a', 'A', 'E', 'aA', '.-', 'a1'].flatMap((x) =>
      [40, 300, 1_000].map((n) => `${x.repeat(n / x.length - 1)}!`),
    );
    let ran = 0;
    let took = 0;
    for (let i = 0; i < 4_000; i++) {
      const source = Array.from({ length: 1 + (i % 9) }, () =>
        pick([true, true, false])
          ? pick(ATOMS) + pick(['', '', '*', '+', '?', '*?'])
          : pick(PIECES),
      ).join('');
      const value = pick(VALUES);
      if (!canTry(source, value)) continue;
      const r = new RegExp(`^(?:${source})$`, pick(['s', 'is']));
      const from = performance.now();
      r.test(value);
      took += performance.now() - from;
      ran++;
    }
    expect(ran).toBeGreaterThan(500);
    expect(took).toBeLessThan(1_000);
  });
});
