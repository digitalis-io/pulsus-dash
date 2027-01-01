import { describe, expect, it } from 'vitest';
import { chipsOf, onlyWords, whyWords } from './chips';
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
    ['.status = "error"', 'status (step or resource) is “error”'],
    ['name = "x"', 'name is x'],
    ['.name = "x"', 'name (step or resource) is x'],
    ['span.name = "x"', 'name (step) is x'],
    ['resource.name = "x"', 'name (resource) is x'],
    ['event.name = "x"', 'name (event) is x'],
    ['instrumentation.name = "x"', 'name (instrumentation) is x'],
    ['.a = "nothing"', 'a is “nothing”'],
    ['.a = "empty"', 'a is “empty”'],
    ['.a = "b or c"', 'a is “b or c”'],
    ['.a = "b, c"', 'a is “b, c”'],
    ['(.a = 1 || .a = "nothing")', 'a is 1 or “nothing”'],
    ['name =~ "(?s).*b.*"', 'name contains “b”'],
    ['name !~ "(?s).*b.*"', 'name doesn’t contain “b”'],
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

  it.each([
    ['resource.region = "eu"', 'region is ', 'eu'],
    ['(.a = 1 || .a = nil)', 'a is ', '1 or nothing'],
    ['.a > 1 && .a <= 5', 'a over , up to ', '1 5'],
    ['.a != nil', '', 'has a'],
    ['status = error', '', 'failed'],
    ['nestedSetParent < 0', '', 'first step of a request'],
  ])('%s has what it asks for apart', (inside, plain, strong) => {
    const [c] = chipsOf(readQuery(`{ ${inside} }`)).steps[0] ?? [];
    const of = (is: boolean) => c?.pieces.filter((x) => x.strong === is).map((x) => x.text);
    expect([of(false)?.join(''), of(true)?.join(' ')]).toEqual([plain, strong]);
    expect(c?.pieces.map((x) => x.text).join('')).toBe(c?.words);
  });

  it('one key in two places says which, and each chip has its field as written', () => {
    const q = readQuery('{ span.a = 1 && resource.b = 2 } && { resource.a = 1 }');
    expect(
      chipsOf(q)
        .steps.flat()
        .map((c) => [c.words, c.field]),
    ).toEqual([
      ['a (step) is 1', 'span.a'],
      ['b is 2', 'resource.b'],
      ['a (resource) is 1', 'resource.a'],
    ]);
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
      hand: {
        at: null,
        words: 'Written by hand',
        pieces: [],
        field: null,
        condition: null,
        can: [],
        from: 0,
        to: 10,
      },
    });
    expect(chipsOf(readQuery(' '))).toEqual({ steps: [], hand: null });
  });

  it('says why a control is off', () => {
    expect(whyWords('two-steps')).toBe('Can’t be counted over two steps');
    expect(onlyWords('beside')).toBe('Asks it of another step of the same request');
  });
});
