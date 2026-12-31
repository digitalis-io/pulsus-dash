import { describe, expect, it } from 'vitest';
import { chipsOf, whyWords } from './chips';
import { readQuery } from './read';

const words = (query: string): string[] =>
  chipsOf(readQuery(query)).steps.flatMap((s) => s.map((c) => c.words));

// unit:traceql-chips (SRF-084): what the chips say.
describe('unit:traceql-chips: words', () => {
  it.each([
    ['resource.region = "eu"', 'region is eu'],
    ['.a != "eu"', 'a is not eu'],
    ['.a = 1', 'a is 1'],
    ['.a = "1"', 'a is “1”'],
    ['.a = "true"', 'a is “true”'],
    ['.a = "5ms"', 'a is “5ms”'],
    ['.a = " x"', 'a is “ x”'],
    ['.a = ""', 'a is empty'],
    ['.a = nil', 'has no a'],
    ['.a != nil', 'has a'],
    ['(.a = 1 || .a = nil)', 'a is 1 or nothing'],
    ['.a =~ "b|c|d"', 'a is b, c or d'],
    ['.a =~ "b|c|d|e|f"', 'a is b, c, d or 2 more'],
    ['status = error', 'failed'],
    ['status != error', 'didn’t fail'],
    ['status = ok', 'status is ok'],
    ['.status = "error"', 'status is “error”'],
    ['name =~ ".*b.*"', 'name contains “b”'],
    ['name !~ ".*b.*"', 'name doesn’t contain “b”'],
    ['name =~ "b.*"', 'name matches b.*'],
    ['name !~ "b.*"', 'name doesn’t match b.*'],
    ['duration > 2000ms', 'duration over 2s'],
    ['duration >= 2s', 'duration at least 2s'],
    ['.a < 5', 'a under 5'],
    ['.a <= 5', 'a at most 5'],
    ['.a > 1 && .a < 5', 'a over 1 and under 5'],
    ['.a > 1 && .a <= 5', 'a over 1, up to 5'],
    ['.a >= 1 && .a < 5', 'a from 1 to under 5'],
    ['.a >= 1 && .a <= 5', 'a from 1 to 5'],
    ['nestedSetParent < 0', 'first step of a request'],
    ['!.a = 1', 'Written by hand'],
  ])('%s: %s', (inside, said) => {
    expect(words(`{ ${inside} }`)).toEqual([said]);
  });

  it('what a press may do to each', () => {
    const { steps, hand } = chipsOf(
      readQuery('{ .a = 1 && .b = "$x" && .c > 1 && !.d = 1 } | select(.b)'),
    );
    expect(steps[0]?.map((c) => [c.at?.item, c.can])).toEqual([
      [0, ['remove', 'negate', 'replace']],
      [1, ['remove', 'negate']],
      [2, ['remove', 'replace']],
      [3, ['remove']],
    ]);
    expect(hand).toMatchObject({
      words: 'Written by hand',
      condition: null,
      can: ['remove'],
      from: 45,
      to: 57,
    });
  });

  it('all of a text by hand is one chip that stays, an empty one has none', () => {
    const all = '{ } >> { }';
    expect(chipsOf(readQuery(all))).toEqual({
      steps: [],
      hand: { at: null, words: 'Written by hand', condition: null, can: [], from: 0, to: 10 },
    });
    expect(chipsOf(readQuery(' '))).toEqual({ steps: [], hand: null });
  });

  it('says why a control is off', () => {
    expect(whyWords('two-steps')).toBe('Can’t be counted over two steps');
  });
});
