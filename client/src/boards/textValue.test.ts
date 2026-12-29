/**
 * unit:text-variable (#888; SRF-017, T07-031): what a typed text is sent as. A plain text is a value, which the
 * planner quotes for its place. A pattern is one closed group, so nothing that is typed joins the query's own
 * expression; one that would leave the group is not sent.
 */
import { describe, expect, it } from 'vitest';
import { cleanText, patternProblem, readPattern, textValue } from './textValue';

describe('unit:text-variable', () => {
  it('plain: the text itself, whatever it is', () => {
    for (const s of ['', 'a.b', '$x', '$__all', '"} or up{a="', '`', '\\', '.*', ')|(', ' '])
      expect(textValue(s, false)).toEqual({ values: [s] });
  });

  it('a pattern is one group, and the empty text the empty group', () => {
    expect(textValue('', true)).toEqual({ all: '(?:)' });
    expect(textValue('a|b', true)).toEqual({ all: '(?:a|b)' });
    expect(textValue('(?i)error', true)).toEqual({ all: '(?:(?i)error)' });
    expect(textValue('.+', true)).toEqual({ all: '(?:.+)' });
  });

  it.each([
    ['(', 'unclosed'],
    ['a(b', 'unclosed'],
    ['(?:a', 'unclosed'],
    ['(?i', 'unsupported'],
    ['[', 'unclosed'],
    ['[a', 'unclosed'],
    ['[]', 'unclosed'],
    ['[^]', 'unclosed'],
    ['[a\\]', 'unclosed'],
    ['[[:alpha:]', 'unclosed'],
    ['[a[b]]', 'unsupported'],
    [')', 'unopened'],
    ['a)|(b', 'unopened'],
    ['(a))(', 'unopened'],
    ['\\', 'escape'],
    ['a\\\\\\', 'escape'],
    ['*', 'repeat'],
    ['+a', 'repeat'],
    ['a|?', 'repeat'],
    ['(*a)', 'repeat'],
    ['(?i)*', 'repeat'],
    ['\\Qa)', 'unsupported'],
    ['\\Q)\\E', 'unsupported'],
    ['(?=a)', 'unsupported'],
    ['(?<!a)', 'unsupported'],
    ['(?x)a # )', 'unsupported'],
    ['(?#)', 'unsupported'],
  ])('%s is not sent: %s', (s, why) => {
    expect(patternProblem(s)).toBe(why);
    expect(textValue(s, true)).toBeNull();
  });

  it.each([
    '',
    'timeout',
    'a|b',
    '|',
    '()',
    '(a|(b))c*',
    'a+?',
    '\\(',
    '\\)\\[\\\\',
    '[)(]',
    '[]a]',
    '[^])]',
    '[\\]\\[]',
    '[[:alpha:])]',
    '(?i)a',
    '(?i:a)',
    '(?P<n>a)',
    '(?<n>a)',
    '^a$',
    'a{2}',
    '{',
    '"',
    '`',
    '$x',
    '# )('.replace(' )(', ''),
  ])('%s is an expression of its own', (s) => {
    expect(patternProblem(s)).toBeNull();
    expect(textValue(s, true)).toEqual({ all: `(?:${s})` });
  });

  it('two texts in one expression, of which one opens a class that the other closes', () => {
    // One class from the first `[` to the last `]`: an expression, though neither text is one.
    expect(new RegExp('(?:[)x(?:[)])').test('x')).toBe(true);
    expect(textValue('[', true)).toBeNull();
    expect(textValue('[)]', true)).toEqual({ all: '(?:[)])' });
    // The same with a quote that the other ends, for engines that have one.
    expect(textValue('\\Q', true)).toBeNull();
    expect(textValue('\\E', true)).toBeNull();
  });

  it('reads a sent pattern back, and no other expression', () => {
    for (const s of ['', 'a|b', '(?i)x', '.+', '(?:a)']) expect(readPattern(`(?:${s})`)).toBe(s);
    for (const s of ['.+', '.*', 'a|b', '(?:a)|(?:b)', '(?:a', '(?:a)b', '(?:'])
      expect(readPattern(s)).toBeNull();
  });

  it('controls go, also those that end a line', () => {
    expect(cleanText('a\r\nb\u0000\tc\u0085')).toBe('abc');
    expect(cleanText('naïve 😀 $x')).toBe('naïve 😀 $x');
    expect(cleanText('a\ud800b')).toBe('a\ufffdb');
  });
});
