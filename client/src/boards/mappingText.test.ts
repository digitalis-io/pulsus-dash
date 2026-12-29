/**
 * unit:mapping-text (#423; VIZ-141, VIZ-144, T28-005): what is typed under When and what it stores, both ways. One
 * field says it all, so what can't be meant is refused and never guessed.
 */
import { describe, expect, it } from 'vitest';
import { matchText, parseMatch, refusalOf, type FieldMatch } from './mappingText';
import { checkBoardSpec } from './spec';
import { textLooks } from '../vis/table/textMappings';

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
    expect(parseMatch(typed, 'numbers')).toEqual(stored);
    expect(parseMatch(typed, 'both')).toEqual(stored);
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
    expect(parseMatch(typed, 'both')).toEqual(stored);
    expect(parseMatch(typed, 'numbers')).toBeNull();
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
    expect(parseMatch(typed, 'numbers')).toBeNull();
    expect(parseMatch(typed, 'both')).toBeNull();
  });

  it.each(['80%', '1,5', 'up', '1 2', '0x10', '""', '/a/', '١'])('%j is no number', (typed) => {
    expect(parseMatch(typed, 'numbers')).toBeNull();
  });

  it('a pattern that isn’t valid, and a text that is too long, are refused', () => {
    expect(parseMatch('/(?=a)/', 'both')).toBeNull();
    expect(parseMatch('x'.repeat(256), 'both')).toEqual(text('x'.repeat(256)));
    expect(parseMatch('x'.repeat(257), 'both')).toBeNull();
    // Long input is read in linear time.
    const at = performance.now();
    parseMatch('1'.repeat(200_000), 'both');
    parseMatch(`${'1'.repeat(200_000)} to x`, 'both');
    expect(performance.now() - at).toBeLessThan(1000);
  });

  it.each<[string, FieldMatch]>([
    ['200', value(200)],
    ['-1.5', value(-1.5)],
    ['007', text('007')],
    ['1e3', text('1e3')],
    ['+5', text('+5')],
    ['12345678901234567890', text('12345678901234567890')],
    ['"5-10"', text('5-10')],
    ['up', text('up')],
    ['/5\\d\\d/', { kind: 'regex', pattern: '5\\d\\d' }],
  ])('%s, where all values are texts: what takes the cell as it reads', (typed, stored) => {
    expect(parseMatch(typed, 'texts')).toEqual(stored);
    // It takes that cell.
    if (!typed.includes('"') && !typed.startsWith('/'))
      expect(textLooks([typed], [{ match: stored }])[0]).not.toBeNull();
  });

  it.each(['>= 500', '5-10', '2024-2025', '1 to 5', '1 to', '< 5'])(
    '%s is no text and takes none: refused where all are texts, by name',
    (typed) => {
      expect(parseMatch(typed, 'texts')).toBeNull();
      expect(refusalOf(typed, 'texts')).toBe('range');
    },
  );

  it('a number with zeros in front, and one too small to be told from 0, are refused where numbers count', () => {
    for (const holds of ['numbers', 'both'] as const) {
      expect(parseMatch('007', holds)).toBeNull();
      expect(refusalOf('007', holds)).toBe('zeros');
      expect(refusalOf('-01.5', holds)).toBe('zeros');
      expect(parseMatch('01 to 05', holds)).toBeNull();
      expect(parseMatch('1e-400', holds)).toBeNull();
      expect(parseMatch('0e5', holds)).toEqual(value(0));
      expect(parseMatch('0.07', holds)).toEqual(value(0.07));
      expect(refusalOf('5 to 1', holds)).toBe('other');
    }
    expect(matchText(text('007'))).toBe('"007"');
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
      expect(parseMatch(matchText(m), 'both')).toEqual(m);
      if (m.kind === 'value' || m.kind === 'range')
        expect(parseMatch(matchText(m), 'numbers')).toEqual(m);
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
