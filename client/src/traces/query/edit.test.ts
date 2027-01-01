import { describe, expect, it } from 'vitest';
import { apply, onlyAs, whyNot, type Edit, type Refusal } from './edit';
import type { Field } from './field';
import { readQuery, type Condition, type Count } from './read';
import type { Value } from './value';

const text = (value: string): Value => ({ type: 'string', value });
const time = (value: string): Value => ({ type: 'duration', value });
const region: Field = { scope: 'resource', key: 'region' };
const name: Field = { intrinsic: 'name' };
const duration: Field = { intrinsic: 'duration' };
const whole: Field = { intrinsic: 'trace:duration' };
const is = (field: Field, ...values: (Value | null)[]): Condition => ({
  kind: 'is',
  field,
  not: false,
  values,
});
const isNot = (field: Field, ...values: (Value | null)[]): Condition => ({
  kind: 'is',
  field,
  not: true,
  values,
});
const FAILED = is({ intrinsic: 'status' }, { type: 'keyword', value: 'error' });
const FIRST: Condition = { kind: 'first' };
const add = (condition: Condition, step?: number): Edit =>
  step === undefined ? { do: 'add', condition } : { do: 'add', condition, step };
const on = (item: number, step = 0) => ({ step, item });
const count = (c: Partial<Count>): Edit => ({
  do: 'count',
  count: { measure: { of: 'rate' }, by: [], keep: null, ...c },
});

const after = (query: string, ...edits: Edit[]): string =>
  edits.reduce((q, e) => {
    expect(whyNot(readQuery(q), e)).toBeNull();
    return apply(readQuery(q), e);
  }, query);

// unit:traceql-chips (SRF-084, T09-024): the tasks of the find page by controls, each with its exact text.
describe('unit:traceql-chips: tasks', () => {
  it.each<[string, Edit[], string]>([
    ['1 is', [add(is(region, text('eu')))], '{ resource.region = "eu" }'],
    [
      '1 is, a number',
      [add(is({ scope: 'span', key: 'a b' }, { type: 'int', value: '1' }))],
      '{ span."a b" = 1 }',
    ],
    ['2 isn’t', [add(isNot(region, text('eu')))], '{ resource.region != "eu" }'],
    [
      '3 one of several',
      [add(is(region, text('eu'), text('us')))],
      '{ (resource.region = "eu" || resource.region = "us") }',
    ],
    [
      '3 none of several',
      [add(isNot(region, text('eu'), text('us')))],
      '{ (resource.region != "eu" && resource.region != "us") }',
    ],
    [
      '4 contains',
      [add({ kind: 'contains', field: name, not: false, text: 'a.b' })],
      '{ name =~ "(?s).*a\\\\.b.*" }',
    ],
    [
      '5 over',
      [add({ kind: 'range', field: duration, min: { value: time('2s'), closed: false } })],
      '{ duration > 2s }',
    ],
    [
      '5 under',
      [
        add({
          kind: 'range',
          field: { scope: 'span', key: 'a' },
          max: { value: { type: 'int', value: '5' }, closed: false },
        }),
      ],
      '{ span.a < 5 }',
    ],
    [
      '5 between',
      [
        add({
          kind: 'range',
          field: duration,
          min: { value: time('1s'), closed: false },
          max: { value: time('2s'), closed: true },
        }),
      ],
      '{ duration > 1s && duration <= 2s }',
    ],
    ['6 exists', [add(isNot(region, null))], '{ resource.region != nil }'],
    ['6 doesn’t', [add(is(region, null))], '{ resource.region = nil }'],
    ['7 failed only', [add(FAILED)], '{ status = error }'],
    ['8 first steps', [add(FIRST), add(FAILED)], '{ nestedSetParent < 0 && status = error }'],
    [
      '8 all steps again',
      [add(FIRST), add(FAILED), { do: 'remove', at: on(0) }],
      '{ status = error }',
    ],
    [
      '9 of the whole request',
      [add({ kind: 'range', field: whole, min: { value: time('2s'), closed: true } })],
      '{ trace:duration >= 2s }',
    ],
    [
      '10 a step in the same request',
      [add(is(region, text('eu'))), { do: 'addStep', conditions: [FAILED, is(name, text('x'))] }],
      '{ resource.region = "eu" } && { status = error && name = "x" }',
    ],
    ['12 all of it out again', [add(FAILED), { do: 'remove', at: on(0) }], '{ }'],
    ['13 per second', [count({})], '{ } | rate()'],
    [
      '13 a percentile',
      [add(FAILED), count({ measure: { of: 'quantile', field: duration, at: [0.95] } })],
      '{ status = error } | quantile_over_time(duration, 0.95)',
    ],
    [
      '13 average',
      [count({ measure: { of: 'avg', field: duration } })],
      '{ } | avg_over_time(duration)',
    ],
    [
      '14, 15 by two, the top five',
      [count({ by: [region, name], keep: { which: 'top', n: 5 } })],
      '{ } | rate() by (resource.region, name) | topk(5)',
    ],
    ['traces again', [count({}), { do: 'count', count: null }], '{ }'],
  ])('%s', (_, edits, result) => {
    expect(after('', ...edits)).toBe(result);
  });
});

describe('unit:traceql-chips: edits', () => {
  it('the rest stays as it was typed', () => {
    const typed = '{span.b=`x`&&  ( span.a = 1 || span.b = 2 )\n && duration>1000ms }|rate( )';
    expect(after(typed, add(FAILED))).toBe(typed.replace('1000ms', '1000ms && status = error'));
    expect(after(typed, { do: 'remove', at: on(1) })).toBe(
      '{span.b=`x`\n && duration>1000ms }|rate( )',
    );
    expect(after(typed, { do: 'replace', at: on(0), condition: FAILED })).toBe(
      typed.replace('span.b=`x`', 'status = error'),
    );
    expect(after(typed, { do: 'negate', at: on(0) })).toBe(
      typed.replace('span.b=`x`', 'span.b!=`x`'),
    );
    expect(after(typed, { do: 'count', count: null })).toBe(typed.replace('|rate( )', ''));
  });

  it('what says the same already changes nothing', () => {
    const typed = '{ span:duration>1000ms && .a = 0x1 && span."b" = "x" }|rate( )';
    const plain = '{ span:duration>1000ms && span."b" = "x" }|rate( )';
    expect(readQuery(typed).steps[0]?.items[1]?.kind).toBe('hand');
    expect(
      after(
        plain,
        add({ kind: 'range', field: duration, min: { value: time('1s'), closed: false } }),
      ),
    ).toBe(plain);
    expect(
      after(plain, {
        do: 'replace',
        at: on(1),
        condition: is({ scope: 'span', key: 'b' }, text('x')),
      }),
    ).toBe(plain);
    expect(after(plain, count({}))).toBe(plain);
  });

  it('a condition beside an “or” by hand puts it in brackets', () => {
    expect(after('{ .a = 1 || .b = 2 }', add(FAILED))).toBe(
      '{ (.a = 1 || .b = 2) && status = error }',
    );
  });

  it('“isn’t” and back, in every form', () => {
    for (const [a, b] of [
      ['.a = 1', '.a != 1'],
      ['.a = nil', '.a != nil'],
      ['.a = "$x = b"', '.a != "$x = b"'],
      ['.a =~ ".*x.*"', '.a !~ ".*x.*"'],
      ['.a =~ "(?s).*x.*"', '.a !~ "(?s).*x.*"'],
      ['(.a = 1 || .a = -2)', '(.a != 1 && .a != -2)'],
    ]) {
      expect(after(`{ ${a ?? ''} }`, { do: 'negate', at: on(0) })).toBe(`{ ${b ?? ''} }`);
      expect(after(`{ ${b ?? ''} }`, { do: 'negate', at: on(0) })).toBe(`{ ${a ?? ''} }`);
    }
  });

  it('“isn’t” of a list that was typed as a pattern stays one', () => {
    const e: Edit = { do: 'negate', at: on(0) };
    expect(after('{ .a =~ "1|2" }', e)).toBe('{ .a !~ "1|2" }');
    expect(after('{ .a !~ "1|2" }', e)).toBe('{ .a =~ "1|2" }');
    expect(after('{ .a =~ "$x|2" }', e)).toBe('{ .a !~ "$x|2" }');
  });

  it('“isn’t” isn’t offered for a text and a number: no step has another one than both', () => {
    const e: Edit = { do: 'negate', at: on(0) };
    expect(whyNot(readQuery('{ (.a = "1" || .a = 1) }'), e)).toBe('nothing-there');
    expect(after('{ (.a = 1 || .a = 1.5) }', e)).toBe('{ (.a != 1 && .a != 1.5) }');
    const mixed = { kind: 'is', field: { scope: 'any', key: 'a' }, not: true } as const;
    const values = [
      { type: 'string', value: '1' },
      { type: 'int', value: '1' },
    ] as const;
    expect(whyNot(readQuery('{ }'), add({ ...mixed, values }))).toBe('value');
  });

  it('a step that is there already isn’t added again, nor a range in two parts', () => {
    const two = '{ .a = 1 } && { status=error && .b = 2 }';
    expect(
      after(two, {
        do: 'addStep',
        conditions: [FAILED, is({ scope: 'any', key: 'b' }, { type: 'int', value: '2' })],
      }),
    ).toBe(two);
    const parts = '{ duration <= 2s && duration > 1s }';
    expect(
      after(
        parts,
        add({
          kind: 'range',
          field: duration,
          min: { value: time('1s'), closed: false },
          max: { value: time('2s'), closed: true },
        }),
      ),
    ).toBe(parts);
  });

  it('“contains” is added beside a pattern that misses texts of several lines', () => {
    expect(
      after('{ name =~ ".*b.*" }', add({ kind: 'contains', field: name, not: false, text: 'b' })),
    ).toBe('{ name =~ ".*b.*" && name =~ "(?s).*b.*" }');
  });

  it('a step without conditions goes, but for the last one', () => {
    const two = '{ .a = 1 } && { .b = 2 }';
    expect(after(two, { do: 'remove', at: on(0) })).toBe('{ .b = 2 }');
    expect(after(two, { do: 'remove', at: on(0, 1) })).toBe('{ .a = 1 }');
    expect(after(two, { do: 'removeStep', step: 1 })).toBe('{ .a = 1 }');
    expect(after(two, add(FAILED, 1))).toBe('{ .a = 1 } && { .b = 2 && status = error }');
    expect(after('{ .a = 1 }', { do: 'removeStep', step: 0 })).toBe('{ }');
  });

  it('what is by hand can go, whole', () => {
    expect(after('{ .a = 1 && !.b = 2 }', { do: 'remove', at: on(1) })).toBe('{ .a = 1 }');
    expect(after('{ .a = 1 || .b = 2 }', { do: 'remove', at: on(0) })).toBe('{ }');
    expect(after('{ .a = 1 } | select(.b)', { do: 'count', count: null })).toBe('{ .a = 1 }');
  });

  it.each<[Refusal, string, Edit]>([
    ['by-hand', '{ .a = 1 } >> { }', add(FAILED)],
    ['by-hand', '{ .a = 1 } >> { }', { do: 'count', count: null }],
    ['by-hand', '{ !.a = 1 }', { do: 'replace', at: on(0), condition: FAILED }],
    ['by-hand', '{ !.a = 1 }', { do: 'negate', at: on(0) }],
    ['by-hand', '{ } | select(.a)', count({})],
    ['by-hand', '{ } | count() > 2', { do: 'addStep', conditions: [FAILED] }],
    ['two-steps', '{ } && { .a = 1 }', count({})],
    ['two-steps', '{ .a = 1 } | rate()', { do: 'addStep', conditions: [FAILED] }],
    ['variable', '{ .a = "$x" }', { do: 'replace', at: on(0), condition: FAILED }],
    ['nothing-there', '{ duration > 1s }', { do: 'negate', at: on(0) }],
    ['nothing-there', '{ nestedSetParent < 0 }', { do: 'negate', at: on(0) }],
    ['nothing-there', '{ }', { do: 'remove', at: on(0) }],
    ['nothing-there', '{ }', { do: 'removeStep', step: 1 }],
    ['nothing-there', '{ }', add(FAILED, 1)],
    ['nothing-there', '', { do: 'remove', at: on(0) }],
    ['value', '', add(is(region))],
    ['value', '', add(is(name, null))],
    ['value', '', add(is(name, { type: 'int', value: '1' }))],
    ['value', '', add(is(region, { type: 'float', value: 'NaN' }))],
    ['value', '', add(is({ intrinsic: 'status' }, { type: 'keyword', value: 'server' }))],
    ['value', '', add(is({ intrinsic: 'status' }, text('error')))],
    ['value', '', add(is({ scope: 'span', key: '' }, text('x')))],
    ['value', '', add({ kind: 'contains', field: name, not: false, text: '' })],
    ['value', '', add({ kind: 'contains', field: duration, not: false, text: 's' })],
    ['value', '', add({ kind: 'range', field: duration })],
    ['value', '', add({ kind: 'range', field: region, min: { value: text('a'), closed: true } })],
    [
      'value',
      '',
      add({
        kind: 'range',
        field: duration,
        min: { value: { type: 'int', value: '5' }, closed: true },
      }),
    ],
    ['value', '', { do: 'addStep', conditions: [] }],
    ['value', '', count({ measure: { of: 'quantile', field: duration, at: [] } })],
    ['value', '', count({ measure: { of: 'quantile', field: duration, at: [95] } })],
    ['value', '', count({ measure: { of: 'sum', field: name } })],
    ['value', '', count({ measure: { of: 'histogram', field: whole } })],
    ['value', '', count({ keep: { which: 'top', n: 0 } })],
  ])('refused as %s, the text stays: %s', (why, query, e) => {
    const q = readQuery(query);
    expect(whyNot(q, e)).toBe(why);
    expect(apply(q, e)).toBe(query);
  });
});

describe('unit:traceql-chips: only', () => {
  const only: Edit = {
    do: 'only',
    condition: is(region, text('eu')),
    within: { min: { value: time('1s'), closed: false }, max: { value: time('4s'), closed: true } },
  };

  it('takes the place of “first step”, and durations are those of the whole request', () => {
    expect(after('{ nestedSetParent < 0 }', only)).toBe(
      '{ resource.region = "eu" && trace:duration > 1s && trace:duration <= 4s }',
    );
    expect(after('{ nestedSetParent < 0 && duration > 500ms }', { ...only, within: {} })).toBe(
      '{ resource.region = "eu" && trace:duration > 500ms }',
    );
  });

  it('asks another step for it where the first has more to meet, so that the list stays exact', () => {
    expect(after('{ nestedSetParent < 0 && name = "x" }', only)).toBe(
      '{ nestedSetParent < 0 && name = "x" && duration > 1s && duration <= 4s } && { resource.region = "eu" }',
    );
    const counted = readQuery('{ nestedSetParent < 0 && name = "x" } | rate()');
    expect(whyNot(counted, only)).toBe('two-steps');
    expect(apply(counted, only)).toBe(counted.text);
  });

  it('is one more condition where the query is about all steps', () => {
    expect(after('{ name = "x" }', only)).toBe(
      '{ name = "x" && resource.region = "eu" && duration > 1s && duration <= 4s }',
    );
    expect(after('', { ...only, within: {} })).toBe('{ resource.region = "eu" }');
    expect(whyNot(readQuery('{ .a = 1 } | select(.b)'), only)).toBeNull();
    expect(after('{ .a = 1 } | rate()', { ...only, within: {} })).toBe(
      '{ .a = 1 && resource.region = "eu" } | rate()',
    );
  });

  it.each<[Refusal, string]>([
    ['two-steps', '| rate()'],
    ['two-steps', '| count_over_time() by (.a) | topk(5)'],
    ['two-steps', '| quantile_over_time(duration, 0.95)'],
    ['two-steps', '| histogram_over_time(duration)'],
    ['two-steps', '| avg_over_time(span.a)'],
    ['by-hand', '| avg(duration) > 1s'],
    ['by-hand', '| count() > 2'],
    ['by-hand', '| select(.a)'],
  ])('is refused as %s where what follows is about first steps: %s', (why, tail) => {
    for (const own of [
      '{ nestedSetParent < 0 }',
      '{ nestedSetParent < 0 && duration > 1s }',
      '{ nestedSetParent < 0 && .a = 1 }',
    ]) {
      const q = readQuery(`${own} ${tail}`);
      expect(whyNot(q, only)).toBe(why);
      expect(apply(q, only)).toBe(q.text);
    }
  });

  it('finds the first step in any of the braces', () => {
    expect(after('{ .a = 1 } && { nestedSetParent < 0 }', { ...only, within: {} })).toBe(
      '{ .a = 1 } && { resource.region = "eu" }',
    );
    expect(after('{ .a = 1 } && { .b = 2 }', only)).toBe(
      '{ .a = 1 } && { .b = 2 } && { resource.region = "eu" && trace:duration > 1s && trace:duration <= 4s }',
    );
  });

  it('the same one twice is once', () => {
    for (const q of [
      '{ name = "x" }',
      '{ nestedSetParent < 0 && name = "x" }',
      '{ .a = 1 } && { .b = 2 }',
    ]) {
      const once = after(q, only);
      expect(after(once, only)).toBe(once);
    }
  });

  it('says beforehand which form it takes', () => {
    const as = (q: string) => onlyAs(readQuery(q));
    expect(as('')).toBe('here');
    expect(as('{ .a = 1 } | rate()')).toBe('here');
    expect(as('{ nestedSetParent < 0 && duration > 1s }')).toBe('instead');
    expect(as('{ nestedSetParent < 0 && .a = 1 }')).toBe('beside');
    expect(as('{ .a = 1 } && { .b = 2 }')).toBe('beside');
    expect(as('{ } >> { }')).toBeNull();
  });
});
