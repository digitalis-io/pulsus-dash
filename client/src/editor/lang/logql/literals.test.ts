import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../../test/random';
import { lexLogQL } from './lexer';
import {
  amountOf,
  listOf,
  listPattern,
  matchesEmpty,
  numberKind,
  numberText,
  quote,
  unquote,
} from './literals';

describe('unit:logql-reader literals', () => {
  it.each([
    ['plain', '"plain"'],
    ['say "hi"', String.raw`"say \"hi\""`],
    ['C:\\temp', String.raw`"C:\\temp"`],
    ['a`b', '"a`b"'],
    ['two\nlines\t', String.raw`"two\nlines\t"`],
    ['\u0000\u001f\u007f', String.raw`"\x00\x1f\x7f"`],
    ['é 日本 🚀', '"é 日本 🚀"'],
    // The server would read a variable.
    ['$HOME ${x} $5 $', String.raw`"\x24HOME \x24{x} $5 $"`],
  ])('writes %j', (value, text) => {
    expect(quote(value)).toBe(text);
    expect(unquote(text)).toBe(value);
  });

  it.each([
    [String.raw`"\u00e9\x41\101\U0001F600"`, 'éAA😀'],
    [String.raw`"\xc3\xa9"`, 'é'],
    ['`a\\n"b`', 'a\\n"b'],
    [String.raw`"\xff"`, null],
    [String.raw`"\q"`, null],
    [String.raw`"\'"`, null],
    [String.raw`"\u12"`, null],
    [String.raw`"\ud800"`, null],
    [String.raw`"\U00110000"`, null],
  ])('reads %s', (token, value) => {
    expect(unquote(token)).toBe(value);
  });

  it.each([
    ['a', ['a']],
    ['a|b', ['a', 'b']],
    ['a|', ['a', '']],
    [String.raw`a\.b|c\|d`, ['a.b', 'c|d']],
    ['a.b', null],
    ['(a|b)', null],
    [String.raw`\d`, null],
    ['a\\', null],
  ])('reads the list %s', (pattern, values) => {
    expect(listOf(pattern)).toEqual(values);
  });

  it('reads back any values it writes, as one token', () => {
    const random = mulberry32(1);
    const parts = [
      'a',
      '"',
      '\\',
      '`',
      '\n',
      '\r',
      '|',
      '.',
      '$x',
      '${',
      'é',
      '🚀',
      '\u0001',
      ' ',
      '(',
      ']',
      '^',
      '-',
    ];
    for (let n = 0; n < 2000; n++) {
      const values = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
        Array.from(
          { length: Math.floor(random() * 6) },
          () => parts[Math.floor(random() * parts.length)],
        ).join(''),
      );
      const token = quote(listPattern(values));
      expect(lexLogQL(token)).toEqual([
        { kind: 'string', from: 0, to: token.length, closed: true },
      ]);
      expect(listOf(unquote(token) ?? '')).toEqual(values);
    }
  });

  it('tells which patterns match the empty text', () => {
    const patterns = [
      '',
      'a',
      'a*',
      'a+',
      'a?',
      'a|',
      '|a',
      '.*',
      '.+',
      '(a*)',
      '(a|b*)c',
      '(a|b*)',
      '(a*)+',
      '(a)*',
      '^$',
      '^a?$',
      '[a]*',
      '[]a]',
      'a{0}',
      'a{0,3}',
      'a{2}',
      '(?:a|)',
      '(?:a|)b',
      String.raw`\d*`,
      String.raw`\*`,
      '(a?)(b?)',
      '(a?)(b)',
      '((a|)|b)c?',
    ];
    for (const p of patterns) {
      expect([p, matchesEmpty(p)]).toEqual([p, new RegExp(`^(?:${p})$`).test('')]);
    }
    // A bracket first in a class is one of its characters, unlike in the browser's patterns.
    expect(matchesEmpty('[]a]')).toBe(false);
    expect(matchesEmpty('[^]a]*')).toBe(true);
    // A question mark after a quantifier only makes it lazy.
    expect(['.+?', 'a{1,2}?', '(a+?)'].map(matchesEmpty)).toEqual([false, false, false]);
    expect(['a*?', 'a??', 'a{0}?'].map(matchesEmpty)).toEqual([true, true, true]);
    expect(matchesEmpty('(?i)a')).toBe(false);
    expect(matchesEmpty('(?i)a*')).toBe(true);
    expect(matchesEmpty('(?P<x>a*)')).toBe(true);
    expect(matchesEmpty('(|)'.repeat(40) + 'x')).toBe(false);
  });

  it('knows the size of a number', () => {
    expect(['1MiB', '1MB', '1kb', '7B', '1m30s', '1.5', 'x'].map(amountOf)).toEqual([
      1_048_576,
      1_000_000,
      1000,
      7,
      90,
      1.5,
      NaN,
    ]);
  });

  it('reads and writes numbers', () => {
    expect(
      ['500', '1.5', '1.5s', '1h30m', '10KB', '-5', '1e5', '5x', '', 'a', '5 '].map(numberKind),
    ).toEqual([
      'number',
      'number',
      'duration',
      'duration',
      'bytes',
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect([500, 0.1, 1e21, 1.5e-7, 0, -1, NaN, Infinity].map(numberText)).toEqual([
      '500',
      '0.1',
      '1000000000000000000000',
      '0.00000015',
      '0',
      null,
      null,
      null,
    ]);
  });
});
