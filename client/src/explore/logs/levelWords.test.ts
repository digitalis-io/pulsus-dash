// unit:log-page chips: the level in words.
import { describe, expect, it } from 'vitest';
import { chipsOf } from '../../editor/lang/logql/chips';
import { levelWords } from './levelWords';

describe('unit:log-page level words', () => {
  it.each([
    ['l=~"(?i)error|err"', 'level is error'],
    ['l!~"(?i)warn|warning|debug"', 'level is not warn or debug'],
    ['l=~"(?i)error"', null],
    ['l="error"', 'level is error'],
    ['l!~"error|warn"', 'level is not error or warn'],
    ['l=~"err.*"', null],
    ['other=~"(?i)error|err"', null],
  ])('%s', (filter, words) => {
    const [, chip] = chipsOf(`{a="b"} | ${filter}`);
    expect(chip && levelWords(chip, 'l')).toBe(words);
    expect(chip && levelWords(chip, null)).toBeNull();
  });
});
