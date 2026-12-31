import { describe, expect, it } from 'vitest';
import { fieldText, readField, type Field } from './field';
import { readQuery, readValue, type Condition } from './read';
import type { Value, ValueType } from './value';

const v = (type: ValueType, value: string): Value => ({ type, value });
const text = (value: string): Value => v('string', value);
const region: Field = { scope: 'resource', key: 'region' };
const is = (field: Field, ...values: (Value | null)[]): Condition => ({
  kind: 'is',
  field,
  not: false,
  values,
});
const not = (c: Condition): Condition => ({ ...c, not: true }) as Condition;

/** The only condition of `{ text }`, or `by hand` with its words. */
function one(inside: string): Condition | string {
  const q = readQuery(`{ ${inside} }`);
  const [item, ...more] = q.steps[0]?.items ?? [];
  expect(more).toEqual([]);
  if (item?.kind === 'condition') return item.condition;
  return `by hand: ${item === undefined ? q.kind : q.text.slice(item.from, item.to)}`;
}

// unit:traceql-chips (SRF-084, T09-024): what is read of a text, and what stays by hand.
describe('unit:traceql-chips: reading', () => {
  it.each<[string, Condition]>([
    ['resource.region = "eu"', is(region, text('eu'))],
    ['resource."region"="eu"', is(region, text('eu'))],
    ['.region != `eu`', not(is({ scope: 'any', key: 'region' }, text('eu')))],
    ['span."a b" = 1', is({ scope: 'span', key: 'a b' }, v('int', '1'))],
    ['span."a.b" = 1', is({ scope: 'span', key: 'a.b' }, v('int', '1'))],
    ['span."say \\"hi\\"" = 1', is({ scope: 'span', key: 'say "hi"' }, v('int', '1'))],
    ['span.a-b/c = 1', is({ scope: 'span', key: 'a-b/c' }, v('int', '1'))],
    ['span.name = "x"', is({ scope: 'span', key: 'name' }, text('x'))],
    ['span.a = "1"', is({ scope: 'span', key: 'a' }, text('1'))],
    ['span.a = 1.0', is({ scope: 'span', key: 'a' }, v('float', '1'))],
    ['span.a = -3', is({ scope: 'span', key: 'a' }, v('int', '-3'))],
    ['span.a = true', is({ scope: 'span', key: 'a' }, v('bool', 'true'))],
    ['span.a = "true"', is({ scope: 'span', key: 'a' }, text('true'))],
    ['span.a = nil', is({ scope: 'span', key: 'a' }, null)],
    ['span.a != nil', not(is({ scope: 'span', key: 'a' }, null))],
    ['status = error', is({ intrinsic: 'status' }, v('keyword', 'error'))],
    ['span:kind != server', not(is({ intrinsic: 'kind' }, v('keyword', 'server')))],
    ['trace:id = "ab"', is({ intrinsic: 'trace:id' }, text('ab'))],
    ['resource.region =~ "eu|us\\\\.1"', is(region, text('eu'), text('us.1'))],
    ['(resource.region = "eu" || resource.region = "us")', is(region, text('eu'), text('us'))],
    ['(span.a = 1 || span.a = "1")', is({ scope: 'span', key: 'a' }, v('int', '1'), text('1'))],
    ['(span.a != 1 && span.a != nil)', not(is({ scope: 'span', key: 'a' }, v('int', '1'), null))],
    [
      'name =~ "(?s).*a\\\\.b.*"',
      { kind: 'contains', field: { intrinsic: 'name' }, not: false, text: 'a.b' },
    ],
    [
      'name !~ "(?s).*ab.*"',
      { kind: 'contains', field: { intrinsic: 'name' }, not: true, text: 'ab' },
    ],
    [
      'name =~ "a.*"',
      { kind: 'matches', field: { intrinsic: 'name' }, not: false, pattern: 'a.*' },
    ],
    ['name !~ "a|b"', { kind: 'matches', field: { intrinsic: 'name' }, not: true, pattern: 'a|b' }],
    [
      'duration > 1h30m',
      {
        kind: 'range',
        field: { intrinsic: 'duration' },
        min: { value: v('duration', '90m'), closed: false },
      },
    ],
    [
      'traceDuration<=.5s',
      {
        kind: 'range',
        field: { intrinsic: 'trace:duration' },
        max: { value: v('duration', '500ms'), closed: true },
      },
    ],
    [
      'span.a >= 1 && span.a < 2.5',
      {
        kind: 'range',
        field: { scope: 'span', key: 'a' },
        min: { value: v('int', '1'), closed: true },
        max: { value: v('float', '2.5'), closed: false },
      },
    ],
    // It misses a text of several lines, which “contains” finds.
    [
      'name =~ ".*ab.*"',
      { kind: 'matches', field: { intrinsic: 'name' }, not: false, pattern: '.*ab.*' },
    ],
    ['scope.a = 1', is({ scope: 'scope', key: 'a' }, v('int', '1'))],
    ['instrumentation.a = 1', is({ scope: 'scope', key: 'a' }, v('int', '1'))],
    ['nestedSetParent < 0', { kind: 'first' }],
    ['nestedSetParent = -1', { kind: 'first' }],
  ])('%s', (inside, condition) => {
    expect(one(inside)).toEqual(condition);
  });

  it.each([
    'span.a = 1 || span.b = 2',
    'span.a = 1 && span.b = 2 || span.c = 3',
    '(span.a = 1 || span.b = 2)',
    '(span.a = 1 && span.a = 2)',
    '(span.a = 1 || span.a =~ "b|c")',
    '(span.a = 1)',
    '!(span.a = 1)',
    '1 = span.a',
    'span.a = span.b',
    'span.a',
    'span.a + 1 = 2',
    'span.a = 1 2',
    'span.a = $x',
    'span.$x = 1',
    'span."$x" = 1',
    'span."a"."b" = 1',
    'span. "a" = 1',
    'span.`a` = 1',
    'span.a:b = 1',
    'parent.a = 1',
    'link.a = 1',
    'span.a = 5ms',
    'span.a = error',
    'span.a > "x"',
    'span.a =~ 1',
    'span.a > nil',
    'span.a = "\\q"',
    'span.a = "\\xff"',
    'span.a = `a\rb`',
    'span.a = 9223372036854775808',
    'status = "error"',
    'status = server',
    'status > ok',
    'kind = nil',
    'name = nil',
    'name = 1',
    'name > "a"',
    'duration > 5',
    'duration > -5ms',
    'duration > 1.5ns',
    'nestedSetParent > 0',
    'nestedSetParent != -1',
    'childCount > 2',
    'true',
  ])('by hand, word for word: %s', (inside) => {
    expect(one(inside)).toBe(`by hand: ${inside}`);
  });

  it.each([
    'checkout',
    '{ span.a = 1',
    '{ span.a = 1 } }',
    '{ span.a = "x }',
    '{ span.a = 1 && }',
    '{ && span.a = 1 }',
    '{ (span.a = 1 }',
    '{ span.a = 1) }',
    '{ span.a = 1 } >> { span.b = 1 }',
    '{ span.a = 1 } || { span.b = 1 }',
    '({ span.a = 1 } && { span.b = 1 })',
    '{ span.a = 1 } { span.b = 1 }',
    '{ span.a = 1 } && ',
    '{ span.a = 1 } | compare({ span.b = 1 })',
    "{ span.a = 'x && y' }",
    '{ span.a = 1 // && span.b = 2\n }',
    '{ span.a = 1 /* } */ }',
    '{ span.a = 1 # }',
    '{ { span.a = 1 } }',
  ])('nothing of it is read: %s', (all) => {
    expect(readQuery(all)).toEqual({ text: all, kind: 'hand', steps: [], tail: null });
  });

  it('a part by hand stands beside those that are read', () => {
    const q = readQuery(
      '{ span.a = 1 && (span.b = 2 || span.c = 3) && status = error } | by(name)',
    );
    expect(
      q.steps[0]?.items.map((i) =>
        i.kind === 'hand' ? q.text.slice(i.from, i.to) : i.condition.kind,
      ),
    ).toEqual(['is', '(span.b = 2 || span.c = 3)', 'is']);
    expect(q.tail).toMatchObject({ kind: 'hand' });
    expect(q.text.slice(q.tail?.from, q.tail?.to)).toBe('| by(name)');
  });

  it('a variable is said, and its text left alone', () => {
    const items = readQuery(
      '{ .a = "$x" && .a = "\\x24x" && .a =~ "${x}|b" && .a = "\\\\$x" && .a = "5$" }',
    ).steps[0]?.items;
    expect(items?.map((i) => i.kind === 'condition' && i.variable)).toEqual([
      true,
      false,
      true,
      true,
      false,
    ]);
    expect(items?.[2]).toMatchObject({ condition: { kind: 'matches', pattern: '${x}|b' } });
  });

  it.each([
    ['| rate()', { measure: { of: 'rate' }, by: [], keep: null }],
    [
      '|quantile_over_time( span:duration , .5, 0.95 ) by (resource."a b", name) | topk(5)',
      {
        measure: { of: 'quantile', field: { intrinsic: 'duration' }, at: [0.5, 0.95] },
        by: [{ scope: 'resource', key: 'a b' }, { intrinsic: 'name' }],
        keep: { which: 'top', n: 5 },
      },
    ],
    [
      '| avg_over_time(span.a) | bottomk(3)',
      {
        measure: { of: 'avg', field: { scope: 'span', key: 'a' } },
        by: [],
        keep: { which: 'bottom', n: 3 },
      },
    ],
  ])('numbers over time: %s', (tail, count) => {
    expect(readQuery(`{ } ${tail}`).tail).toMatchObject({ kind: 'count', count });
  });

  it.each([
    '| rate(',
    '| rate() by ()',
    '| rate() by (name,)',
    '| rate() by (parent.a)',
    '| rate() | topk(0)',
    '| rate() | topk($n)',
    '| rate() | topk(5) | topk(2)',
    '| rate() with (exemplars=true)',
    '| quantile_over_time(duration)',
    '| quantile_over_time(duration, 95)',
    '| quantile_over_time(name, .5)',
    '| histogram_over_time(status)',
    '| count() > 2',
    '| select(name)',
    '|',
  ])('what follows stays by hand: %s', (tail) => {
    const q = readQuery(`{ span.a = 1 } ${tail}`);
    expect(q.kind).toBe('query');
    expect(q.tail).toMatchObject({ kind: 'hand', from: 15, to: 15 + tail.length });
  });

  it('is quick for a long text', () => {
    const many = `{ ${Array.from({ length: 2500 }, (_, i) => `span.a = ${i}`).join(' && ')} }`;
    const sets = Array.from({ length: 8000 }, () => '{ }').join('&&');
    const began = performance.now();
    expect(readQuery(many).steps[0]?.items).toHaveLength(2500);
    expect(readQuery(sets).steps).toHaveLength(8000);
    expect(readQuery('('.repeat(60_000)).kind).toBe('hand');
    expect(performance.now() - began).toBeLessThan(1000);
  });
});

describe('unit:traceql-chips: fields', () => {
  it.each<[Field, string]>([
    [{ scope: 'resource', key: 'a.b' }, 'resource.a.b'],
    [{ scope: 'any', key: 'a' }, '.a'],
    [{ scope: 'span', key: 'a b' }, 'span."a b"'],
    [{ scope: 'span', key: 'a-b' }, 'span."a-b"'],
    [{ scope: 'span', key: '1st' }, 'span."1st"'],
    [{ scope: 'span', key: 'a.' }, 'span."a."'],
    [{ scope: 'span', key: 'say "hi"\\' }, 'span."say \\"hi\\"\\\\"'],
    [{ scope: 'event', key: '$HOME' }, 'event."\\x24HOME"'],
    [{ scope: 'scope', key: 'a b' }, 'instrumentation."a b"'],
    [{ intrinsic: 'trace:duration' }, 'trace:duration'],
  ])('%j is %s and back', (field, written) => {
    expect(fieldText(field)).toBe(written);
    expect(readField(written)).toEqual(field);
  });

  it('what is no field, or can’t be written', () => {
    for (const bad of [
      '',
      'region',
      'span.',
      'span.""',
      'span.a = 1',
      ' span.a',
      'toString',
      'nestedSetParent',
    ])
      expect([bad, readField(bad)]).toEqual([bad, null]);
    expect(fieldText({ scope: 'span', key: '' })).toBeNull();
    expect(fieldText({ scope: 'span', key: '\ud800' })).toBeNull();
  });

  it('a value alone, as the address has it', () => {
    expect(readValue('"1"')).toEqual(text('1'));
    expect(readValue('1')).toEqual(v('int', '1'));
    expect(readValue('nil')).toBeNull();
    for (const bad of ['', '"1', 'north', '1 2'])
      expect([bad, readValue(bad)]).toEqual([bad, undefined]);
  });
});
