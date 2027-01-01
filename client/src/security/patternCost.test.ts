// unit:pattern-cost: which patterns of a person the browser may run, told without running them.
import { describe, expect, it } from 'vitest';
import { canTry, patternCost, searchable } from './patternCost';

describe('unit:pattern-cost', () => {
  it.each([
    ['(a+)+$'],
    ['(\\w+\\s?)+:'],
    ['(a|a)*b'],
    ['(a|aa)+$'],
    ['(.*a){12}'],
    ['((ab)*)*c'],
    ['(?:\\d+,?)*x'],
    ['(a?){20}a{20}'],
    ['(x|y|z)(x|y|z)(x|y|z)(x|y|z)'],
    // Not known here.
    ['(?=a)b'],
    ['(a)\\1'],
    ['\\p{L}+'],
    ['[[:alpha:]]+'],
    ['a**'],
    ['('],
    ['a'.repeat(501)],
  ])('%s is never run', (source) => {
    expect(patternCost(source)).toBeNull();
    expect(searchable(source, 1_000)).toBe(0);
    expect(canTry(source, 'a')).toBe(false);
  });

  it.each<readonly [string, number]>([
    ['timeout', 0],
    ['error|warn|(?:time|hang)[ -]?out', 1],
    ['status=5\\d\\d', 0],
    ['took=\\d+ms', 1],
    ['error.*timeout', 1],
    ['https?://\\S+', 1],
    ['(\\d{1,3}\\.){3}\\d{1,3}', 1],
    ['(?:ab)+c', 1],
    ['\\bpanic\\b', 0],
    ['a{b', 0],
    // Two that take the same share it out.
    ['a*a*b', 2],
    ['\\w+\\d+', 2],
    ['a*b*a*', 2],
    ['(.*)-[^-]*-[^-]*', 2],
    ['a?a?a?a?a', 4],
    ['.*a.*b.*c', 3],
  ])('%s costs the length to the power of %i', (source, power) => {
    expect(patternCost(source)?.power).toBe(power);
  });

  it('a search goes as far as the steps allow, or not at all', () => {
    expect(searchable('timeout', 20_000)).toBe(20_000);
    expect(searchable('took=\\d+ms', 2_000)).toBe(2_000);
    const far = searchable('error.*timeout', 2_000);
    expect(far).toBeGreaterThan(1_000);
    expect(far).toBeLessThan(2_000);
    expect(searchable('.*a.*b.*c', 2_000)).toBe(0);
    // Against one value it is tried from one place alone.
    expect(canTry('(.*)-[^-]*-[^-]*', 'web-7bfbf8f66c-x2k9p')).toBe(true);
    expect(canTry('a?'.repeat(30), 'a'.repeat(30))).toBe(false);
  });
});
