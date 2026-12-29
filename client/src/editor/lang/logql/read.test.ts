import { describe, expect, it } from 'vitest';
import { readQuery, selects, unitsOf, type Filter } from './read';

/** The parts of a text, each as `kind: its text`. */
const parts = (text: string) => {
  const q = readQuery(text);
  const items = q.selector?.items ?? [];
  return [...items, ...q.stages].map((p) => `${p.kind}: ${text.slice(p.from, p.to)}`);
};
const filter = (text: string): Filter | null => {
  const [s] = readQuery(`{a="b"} ${text}`).stages;
  return s?.kind === 'filter' ? s.filter : null;
};

describe('unit:logql-reader read', () => {
  it('reads a line filter after the names that a parser takes', () => {
    expect(parts('{a="b"} | json a, b != "x"')).toEqual([
      'condition: a="b"',
      'parser: | json a, b',
      'line: != "x"',
    ]);
  });

  it('reads the selector and the stages, each with its place', () => {
    expect(
      parts(
        '{app="shop", pod=~"a|b" } |= "x" or `y` != "z"\n  | json | logfmt --strict a="b", c | status>=500 and (x="1" or y!="2") | line_format "{{.a}}"',
      ),
    ).toEqual([
      'condition: app="shop"',
      'condition: pod=~"a|b"',
      'line: |= "x" or `y`',
      'line: != "z"',
      'parser: | json',
      'parser: | logfmt --strict a="b", c',
      'filter: | status>=500 and (x="1" or y!="2")',
      'other: | line_format "{{.a}}"',
    ]);
  });

  it.each([
    ['json', null],
    ['json a="b.c", d', ['a', 'd']],
    ['logfmt --strict --keep-empty', null],
    ['pattern `<ip> - <_> <who>`', ['ip', '_', 'who']],
    ['regexp "(?P<x>a)(b)(?P<y>c)"', ['x', 'y']],
    ['unpack', null],
    ['JSON', null],
  ])('knows what the parser %s gives', (stage, fields) => {
    expect(readQuery(`{a="b"} | ${stage}`).stages).toMatchObject([{ kind: 'parser', fields }]);
  });

  it.each([
    'label_format a=b,c="{{.d}}"',
    'drop a!="x", b',
    'keep a, b',
    'decolorize',
    'unwrap x',
    'unwrap duration(x)',
    'line_format `{{.x}}`',
  ])('keeps the stage %s', (stage) => {
    expect(parts(`{a="b"} | ${stage} != "x"`)).toEqual([
      'condition: a="b"',
      ...(stage === 'drop a!="x", b' || stage === 'keep a, b'
        ? // The label's own condition, as the database reads it.
          [`other: | ${stage} != "x"`]
        : [`other: | ${stage}`, 'line: != "x"']),
    ]);
  });

  it('reads and, or, commas and brackets as the database binds them', () => {
    expect(filter('| a="1" or b="2" and c="3", d=4')).toMatchObject({
      join: 'or',
      items: [{ name: 'a' }, { join: 'and', items: [{ name: 'b' }, { name: 'c' }, { name: 'd' }] }],
    });
    expect(filter('| (a="1" OR b="2") AND c>1.5s')).toMatchObject({
      join: 'and',
      items: [
        { paren: true, items: [{ join: 'or' }] },
        { name: 'c', op: '>', value: { text: '1.5s' } },
      ],
    });
    // Words of the language are names where a name is due.
    expect(filter('| or="1" or and="2"')).toMatchObject({
      join: 'or',
      items: [{ name: 'or' }, { name: 'and' }],
    });
    expect(filter('| (json="1")')).toMatchObject({ items: [{ name: 'json' }] });
    expect(filter('| a=ip("10.0.0.0/8")')).toMatchObject({
      value: { kind: 'ip', text: '10.0.0.0/8' },
    });
  });

  it.each([
    // Being typed.
    ['{', []],
    ['{app', ['hand: app']],
    ['{app=', ['hand: app=']],
    ['{app="sh', ['hand: app="sh']],
    ['{app="shop"', ['condition: app="shop"']],
    ['{app="shop" |= "x"', ['condition: app="shop"', 'line: |= "x"']],
    ['{app="shop", po} | json', ['condition: app="shop"', 'hand: po', 'parser: | json']],
    ['{app="shop"} |', ['condition: app="shop"', 'hand: |']],
    ['{app="shop"} |= ', ['condition: app="shop"', 'hand: |=']],
    ['{app="shop"} |= "x', ['condition: app="shop"', 'hand: |= "x']],
    [
      '{app="shop"} | json | status>',
      ['condition: app="shop"', 'parser: | json', 'hand: | status>'],
    ],
    [
      '{app="shop"} | a="1" and | json',
      ['condition: app="shop"', 'hand: | a="1" and', 'parser: | json'],
    ],
    ['{app="shop"} | (a="1" | json', ['condition: app="shop"', 'hand: | (a="1"', 'parser: | json']],
    ['{app="shop"} | status!="x', ['condition: app="shop"', 'hand: | status!="x']],
    // Not the language.
    [
      '{app="shop"} | foo bar | json',
      ['condition: app="shop"', 'hand: | foo bar', 'parser: | json'],
    ],
    ['{app="shop"} | pattern="x"', ['condition: app="shop"', 'hand: | pattern="x"']],
    ['{app="shop"} | a>"5"', ['condition: app="shop"', 'hand: | a>"5"']],
    ['{app="shop"} |= "\\q"', ['condition: app="shop"', 'hand: |= "\\q"']],
    ['{"a.b"="shop"}', ['hand: "a.b"="shop"']],
    ['{app="shop"} | json [5m]', ['condition: app="shop"', 'parser: | json', 'hand: [5m]']],
    // A comment: the database refuses it, and the text keeps it.
    [
      '{app="shop"} # why | "\n | json',
      ['condition: app="shop"', 'hand: # why | "', 'parser: | json'],
    ],
    [
      '{app="shop", # why\n pod="a"}',
      ['condition: app="shop"', 'hand: # why', 'condition: pod="a"'],
    ],
  ])('reads what it can of %s', (text, want) => {
    expect(parts(text)).toEqual(want);
  });

  it('tells queries that count and texts that are none', () => {
    const kind = (text: string) => readQuery(text).kind;
    expect(kind('sum by (app) (count_over_time({app="a"}[5m]))')).toBe('metric');
    expect(kind('sum(rate({app="a"}[5m])) by (app) > 5')).toBe('metric');
    expect(kind('100 * rate({app="a"}[5m])')).toBe('metric');
    expect(kind('  ')).toBe('empty');
    expect(kind('timeout')).toBe('hand');
    expect(kind('({app="a"})')).toBe('hand');
    expect(readQuery('sum(').stages).toEqual([{ kind: 'hand', comment: false, from: 0, to: 4 }]);
  });

  it('knows which selectors the database refuses', () => {
    const ok = (s: string) => selects(readQuery(s).selector);
    expect(
      ['{a="b"}', '{a!=""}', '{a=~".+"}', '{a!~".*"}', '{a!="b",c="d"}', '{a=~"b|c"}'].map(ok),
    ).not.toContain(false);
    expect(
      ['{}', '{a=""}', '{a!="b"}', '{a=~".*"}', '{a=~"b|"}', '{a!~"b"}', ''].map(ok),
    ).not.toContain(true);
  });

  it('takes conditions on one field joined by or as one', () => {
    const units = (text: string) =>
      unitsOf(filter(text) ?? expect.fail()).map((u) => [u.name, u.not, u.values]);
    expect(units('| a="1" or a="2"')).toEqual([['a', false, ['1', '2']]]);
    expect(units('| (a="1" or a="2") and b!="3", c=~"x|y"')).toEqual([
      ['a', false, ['1', '2']],
      ['b', true, ['3']],
      ['c', false, ['x', 'y']],
    ]);
    expect(units('| a="1" or b="2"')).toEqual([[null, false, null]]);
    // On one field all the same, but not a list of values.
    for (const f of [
      'a="1" or a!="2"',
      'a="1" or a=~"2"',
      'a="1" or a="$x"',
      'a="1" or (a>5 and a<6)',
    ]) {
      expect(units(`| ${f}`)).toEqual([['a', false, null]]);
    }
    expect(units('| a=~"x.*" and b>5')).toEqual([
      ['a', false, null],
      ['b', false, null],
    ]);
  });
});
