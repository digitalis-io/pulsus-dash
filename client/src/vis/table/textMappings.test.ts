// unit:value-mappings (VIZ-141, T28-005): the mappings of a table's text column.
import { describe, expect, it } from 'vitest';
import type { FieldMapping } from '../../engine/api';
import { textLooks } from './textMappings';

const looks = (texts: readonly string[], m: readonly FieldMapping[]) =>
  textLooks(texts, m).map((x) => x?.text ?? null);
const text = (t: string, shown: string): FieldMapping => ({
  match: { kind: 'text', text: t },
  text: shown,
});
const regex = (pattern: string, shown = 'hit'): FieldMapping => ({
  match: { kind: 'regex', pattern },
  text: shown,
});
const value = (v: number, shown = 'number'): FieldMapping => ({
  match: { kind: 'value', value: v },
  text: shown,
});

describe('text mappings', () => {
  it('a text that is a plain number equals a value, and itself', () => {
    expect(
      looks(
        ['200', '200.0', '-1.5', '2e2', ' 200', '0x1', '404'],
        [value(200), value(-1.5, 'low')],
      ),
    ).toEqual(['number', 'number', 'low', null, null, null, null]);
    expect(looks(['200'], [text('200', 'OK')])).toEqual(['OK']);
    // An id with leading zeros is no number.
    expect(looks(['007', '7'], [value(7)])).toEqual([null, 'number']);
    expect(looks(['007'], [text('007', 'Bond')])).toEqual(['Bond']);
  });

  it('a range takes no text; an empty cell has a mapping of its own', () => {
    expect(looks(['5'], [{ match: { kind: 'range', gte: 0 }, text: 'x' }])).toEqual([null]);
    expect(looks(['', 'a'], [text('', 'none')])).toEqual(['none', null]);
    expect(looks([''], [value(0)])).toEqual([null]);
  });

  it('a pattern matches the whole text, a line break as a space', () => {
    expect(looks(['err', 'errors', 'an err'], [regex('err')])).toEqual(['hit', null, null]);
    expect(looks(['a\nb'], [regex('a b')])).toEqual(['hit']);
    expect(looks(['x'.repeat(257)], [regex('x*')])).toEqual([null]);
    // A pattern outside the portable subset matches nothing.
    expect(looks(['a'], [regex('(?=a)a')])).toEqual([null]);
  });

  it('the first that matches', () => {
    expect(looks(['500', '503', 'n/a'], [value(503, 'Busy'), regex('5\\d\\d', 'Error')])).toEqual([
      'Error',
      'Busy',
      null,
    ]);
  });
});
