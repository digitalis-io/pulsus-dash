// prop:pattern-words: what is written for words reads back as the same words; any other pattern stays as it is (T09-026).
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../test/random';
import { patternOf, patternWords } from './patternWords';

const SIGNS = ['.', '*', '.*', '+', '|', '(', ')', '[', ']', '"', "'", '`', '\\', '$', '^', '{2}'];
const LETTERS = ['a', 'b-c', '/x', ' ', 'ü', '日', '7'];

describe('prop:pattern-words', () => {
  it('starts, ends and contains read back the same, with any text', () => {
    const r = mulberry32(26);
    const of = [...SIGNS, ...LETTERS];
    for (let i = 0; i < 4000; i++) {
      const n = 1 + Math.floor(r() * 6);
      const text = Array.from({ length: n }, () => of[Math.floor(r() * of.length)]).join('');
      for (const how of ['starts', 'ends', 'contains'] as const)
        expect(patternWords(patternOf({ how, text }))).toEqual({ how, text });
    }
  });
  it.each(['a+.*', '.*a|b.*', '.*', '.*.*', '', 'a.c', '.*a\\-b.*', '\\d+', '(?i).*a.*', 'a.*b.*'])(
    'any other pattern is “matches”, as written: %s',
    (value) => {
      expect(patternWords(value)).toEqual({ how: 'matches', text: value });
    },
  );
  it('is the pattern that is written', () => {
    expect(patternOf({ how: 'contains', text: 'a.b' })).toBe('.*a\\.b.*');
    expect(patternOf({ how: 'matches', text: 'a.b' })).toBe('a.b');
  });
});
