/**
 * unit:mapping-text (#423; VIZ-141, VIZ-144, T28-005): what is typed under When and what it stores, both ways. One
 * field says it all, so what can't be meant is refused and never guessed.
 */
import { describe, expect, it } from 'vitest';
import { matchText, parseMatch, type FieldMatch } from './mappingText';
import { checkBoardSpec } from './spec';

const range = (r: Omit<FieldMatch, 'kind'>): FieldMatch => ({ kind: 'range', ...r });
const value = (v: number): FieldMatch => ({ kind: 'value', value: v });
const text = (s: string): FieldMatch => ({ kind: 'text', text: s });

describe('what is typed', () => {
  it.each<[string, FieldMatch]>([
    ['0', value(0)],
    [' -1.5 ', value(-1.5)],
    ['−2', value(-2)],
    ['1e3', value(1000)],
    ['1e-5', value(0.00001)],
    ['.5', value(0.5)],
    ['1 to 5', range({ gte: 1, lte: 5 })],
    ['1..5', range({ gte: 1, lte: 5 })],
    ['1 - 5', range({ gte: 1, lte: 5 })],
    ['1–5', range({ gte: 1, lte: 5 })],
    ['-5 to -1', range({ gte: -5, lte: -1 })],
    ['-5 - -1', range({ gte: -5, lte: -1 })],
    ['0.5..1.5', range({ gte: 0.5, lte: 1.5 })],
    ['1 to <5', range({ gte: 1, lt: 5 })],
    ['1 TO < 5', range({ gte: 1, lt: 5 })],
    ['>4 to <=9', range({ gt: 4, lte: 9 })],
    ['>= 80', range({ gte: 80 })],
    ['≥80', range({ gte: 80 })],
    ['> 80', range({ gt: 80 })],
    ['<5', range({ lt: 5 })],
    ['<= 5', range({ lte: 5 })],
  ])('%s, on every kind', (typed, stored) => {
    expect(parseMatch(typed, false)).toEqual(stored);
    expect(parseMatch(typed, true)).toEqual(stored);
  });

  it.each<[string, FieldMatch]>([
    ['up', text('up')],
    [' error 500 ', text('error 500')],
    ['80%', text('80%')],
    ['""', text('')],
    ['"0"', text('0')],
    ['"5 to 1"', text('5 to 1')],
    ['" a "', text(' a ')],
    ['"', text('"')],
    ['//', text('//')],
    ['/err.*/', { kind: 'regex', pattern: 'err.*' }],
    ['/a/b/', { kind: 'regex', pattern: 'a/b' }],
  ])('%s, where there are texts', (typed, stored) => {
    expect(parseMatch(typed, true)).toEqual(stored);
    expect(parseMatch(typed, false)).toBeNull();
  });

  it.each([
    '',
    '  ',
    '5 to 1',
    '5 to 5',
    '1 to',
    '>',
    '> 80 to',
    '>= 80 to >90',
    '1e16',
    '-2e15 to 0',
    '1e999',
  ])('%j is refused everywhere', (typed) => {
    expect(parseMatch(typed, false)).toBeNull();
    // A comparison that isn't finished is a text only by itself.
    if (!['1 to', '>', '> 80 to', '>= 80 to >90'].includes(typed))
      expect(parseMatch(typed, true)).toBeNull();
  });

  it.each(['80%', '1,5', 'up', '1 2', '0x10', '""', '/a/', '١'])('%j is no number', (typed) => {
    expect(parseMatch(typed, false)).toBeNull();
  });

  it('a pattern that isn’t valid, and a text that is too long, are refused', () => {
    expect(parseMatch('/(?=a)/', true)).toBeNull();
    expect(parseMatch('x'.repeat(256), true)).toEqual(text('x'.repeat(256)));
    expect(parseMatch('x'.repeat(257), true)).toBeNull();
    // Long input is read in linear time.
    const at = performance.now();
    parseMatch('1'.repeat(200_000), true);
    parseMatch(`${'1'.repeat(200_000)} to x`, true);
    expect(performance.now() - at).toBeLessThan(1000);
  });

  it('as it reads', () => {
    expect(matchText(value(0))).toBe('0');
    expect(matchText(range({ gte: 1, lte: 5 }))).toBe('1 to 5');
    expect(matchText(range({ gte: 1, lt: 5 }))).toBe('1 to <5');
    expect(matchText(range({ gt: 4, lte: 9 }))).toBe('>4 to <=9');
    expect(matchText(range({ gt: 4, lt: 9 }))).toBe('>4 to <9');
    expect(matchText(range({ gte: 80 }))).toBe('>= 80');
    expect(matchText(range({ lt: 5 }))).toBe('< 5');
    expect(matchText(text(''))).toBe('""');
    expect(matchText(text('0'))).toBe('"0"');
    expect(matchText(text('up'))).toBe('up');
    expect(matchText({ kind: 'regex', pattern: 'err.*' })).toBe('/err.*/');
    expect(matchText(range({ gte: 0.8, lt: 0.9 }), (v) => `${String(v * 100)} %`)).toBe(
      '80 % to <90 %',
    );
  });

  it('10,000 of them there and back', () => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const number = (): number =>
      pick([
        () => Math.floor(rnd() * 200) - 100,
        () => (rnd() - 0.5) * 10 ** Math.floor(rnd() * 14),
        () => rnd() * 10 ** -Math.floor(rnd() * 300),
        () => pick([1e15, -1e15, 0.1, 5e-324]),
      ])() || 0;
    const CHARS = [
      '0',
      '1',
      '5',
      '"',
      '/',
      ' ',
      't',
      'o',
      '.',
      '-',
      '<',
      '>',
      '=',
      'e',
      'é',
      '😀',
      '\\',
      '%',
    ];
    const word = (): string =>
      Array.from({ length: Math.floor(rnd() * 8) }, () => pick(CHARS)).join('');
    const one = (): FieldMatch => {
      const k = rnd();
      if (k < 0.25) return value(number());
      if (k < 0.6) {
        const [a, b] = [number(), number()].sort((x, y) => x - y) as [number, number];
        const lo = pick([{ gt: a }, { gte: a }, {}]);
        const hi = pick([{ lt: b }, { lte: b }]);
        if (a === b) return range(hi);
        return range(rnd() < 0.2 && 'gt' in lo ? lo : { ...lo, ...hi });
      }
      if (k < 0.85) return text(word());
      return {
        kind: 'regex',
        pattern: pick(['a', '/', 'a/b', ' x ', '(up)?', '\\d+', '"q"', '.*']),
      };
    };
    for (let i = 0; i < 10_000; i++) {
      const m = one();
      expect(parseMatch(matchText(m), true)).toEqual(m);
      if (m.kind === 'value' || m.kind === 'range')
        expect(parseMatch(matchText(m), false)).toEqual(m);
      if (i % 100 === 0)
        expect(
          checkBoardSpec({
            title: 'B',
            panels: [
              {
                id: 'p',
                title: 'A',
                grid: { x: 0, y: 0, w: 6, h: 6 },
                query: { lang: 'promql', text: 'up' },
                vis: {
                  kind: 'table',
                  fields: { defaults: { mappings: [{ match: m, text: 'x' }] } },
                },
              },
            ],
            sections: [],
          }),
        ).toEqual([]);
    }
  });
});
