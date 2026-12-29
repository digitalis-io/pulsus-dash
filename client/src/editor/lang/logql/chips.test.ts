import { describe, expect, it } from 'vitest';
import { chipsOf } from './chips';

const words = (text: string) => chipsOf(text).map((c) => c.words);

describe('unit:logql-reader chips', () => {
  it('says each part in words, with its place and what can be done to it', () => {
    const text = '{app="shop"} |= "slow" | json | status=~"500|502" | keep a | foo';
    expect(
      chipsOf(text).map((c) => [c.kind, c.words, text.slice(c.from, c.to), c.can.length]),
    ).toEqual([
      ['label', 'app is shop', 'app="shop"', 3],
      ['text', 'contains “slow”', '|= "slow"', 3],
      ['parser', 'read as JSON', '| json', 0],
      ['field', 'status is 500 or 502', 'status=~"500|502"', 3],
      ['stage', 'keep', '| keep a', 0],
      ['hand', 'written by hand', '| foo', 0],
    ]);
    expect(chipsOf(text)[3]).toMatchObject({ field: 'status', not: false, values: ['500', '502'] });
  });

  it.each([
    ['a!="1"', 'a is not 1'],
    ['a=""', 'has no a'],
    ['a!=""', 'has a'],
    ['a=~"1|2|3|4"', 'a is 1, 2, 3 or 4'],
    ['a=~"1|2|3|4|5"', 'a is 1, 2, 3 or 2 more'],
    ['a=~"1|"', 'a is 1 or empty'],
    ['a=~"1.*"', 'a matches 1.*'],
    ['a!~"1.*"', 'a doesn’t match 1.*'],
    ['a>1.5s', 'a above 1.5s'],
    ['a>=1', 'a at least 1'],
    ['a<1', 'a below 1'],
    ['a<=1', 'a at most 1'],
    ['a==1', 'a is 1'],
    ['a=ip("10.0.0.0/8")', 'a is an address in 10.0.0.0/8'],
    ['a="1" or a="2"', 'a is 1 or 2'],
    ['a="1" or b="2"', 'a is 1 or b is 2'],
    ['a="1" or (a>=5 and a<6)', 'a is 1 or a at least 5 and a below 6'],
    ['a="1" or b="2" or c="3" or d="4" or e="5"', 'several conditions, joined by “or”'],
    ['a=~"(?i)error|err"', 'a is error or err, in any case'],
    ['a="$x"', 'a is $x'],
  ])('says %s', (filter, want) => {
    expect(words(`{x="y"} | ${filter}`)).toEqual(['x is y', want]);
  });

  it('says line filters and parsers', () => {
    expect(
      words('{x="y"} != "a" or "b" |~ "a.*" !~ "b" |= ip("10.0.0.1") | pattern "<a>"'),
    ).toEqual([
      'x is y',
      'doesn’t contain “a” or “b”',
      'matches “a.*”',
      'doesn’t match “b”',
      'has an address in 10.0.0.1',
      'fields by pattern',
    ]);
  });

  it('offers only what a click can do for certain', () => {
    const can = (part: string) => chipsOf(`{x="y"} ${part}`)[1]?.can;
    for (const part of [
      '| a="1"',
      '| a=~"1|2"',
      '| a="1" or a="2"',
      '| a=~"(?i)x"',
      '|= "x"',
      '!= "x" or "y"',
    ]) {
      expect([part, can(part)]).toEqual([part, ['remove', 'negate', 'replace']]);
    }
    for (const part of ['| a=~"1.*"', '| a=ip("10.0.0.0/8")', '|~ "x"', '|= ip("10.0.0.0/8")']) {
      expect([part, can(part)]).toEqual([part, ['remove', 'negate']]);
    }
    for (const part of [
      '| a>5',
      '| a=5',
      '| a="$x"',
      '| a="1" or a!="2"',
      '| a="1" or b="2"',
      '| a="1" or a>2',
      '|= "$x"',
      '|~ "${x}"',
    ]) {
      expect([part, can(part)]).toEqual([part, ['remove']]);
    }
  });

  it('gives a query that counts one chip, and an empty one none', () => {
    expect(chipsOf(' rate({a="b"}[5m]) ')).toMatchObject([
      { kind: 'metric', from: 1, to: 18, can: [] },
    ]);
    expect(chipsOf('')).toEqual([]);
  });

  it('lets a parser go when nothing reads its fields', () => {
    expect(chipsOf('{a="b"} | logfmt | s="1" | json | keep a |= "x"').map((c) => c.can)).toEqual([
      ['remove', 'negate', 'replace'],
      [],
      ['remove', 'negate', 'replace'],
      ['remove'],
      [],
      ['remove', 'negate', 'replace'],
    ]);
  });
});
