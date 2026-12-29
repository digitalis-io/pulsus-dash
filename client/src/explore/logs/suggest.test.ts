// unit:log-page suggestions (SRF-081).
import { describe, expect, it } from 'vitest';
import { readBox, type KnownField, type KnownFields } from '../../editor/lang/logql/box';
import { boxValue, suggest, typedAt } from './suggest';

const field = (
  name: string,
  values: [string, number][] = [],
  o: Partial<KnownField> = {},
): KnownField => ({
  name,
  source: 'line',
  parsers: ['json'],
  type: 'string',
  lines: 10,
  values: values.map(([value, lines]) => ({ value, lines })),
  ...o,
});
const KNOWN: KnownFields = {
  complete: true,
  level: { field: 'detected_level', source: 'metadata', parsers: [] },
  fields: [
    field('http_status'),
    field('status', [
      ['200', 8],
      ['500', 2],
    ]),
    field('level', [['error', 1]]),
    field('upstream', [
      ['payments', 4],
      ['error page', 1],
    ]),
    field(
      'detected_level',
      [
        ['info', 7],
        ['error', 3],
      ],
      { source: 'metadata', parsers: [] },
    ),
  ],
};
const inserts = (
  text: string,
  caret = text.length,
  counted = null as null | [string, number][],
) => {
  const typed = typedAt(text, caret);
  if (typed === null) return null;
  const more = counted?.map(([value, lines]) => ({ value, lines })) ?? null;
  return suggest(typed, KNOWN, more).map(
    (s) => text.slice(0, typed.from) + s.insert + text.slice(typed.to),
  );
};

describe('unit:log-page suggestions', () => {
  it('offers fields, the level first and once', () => {
    expect(inserts('')).toEqual(['level:', 'http_status:', 'status:', 'upstream:']);
    expect(inserts('timeout ST')).toEqual([
      'timeout status:',
      'timeout http_status:',
      'timeout upstream:',
    ]);
    expect(inserts('-sta')).toEqual(['-status:', '-http_status:']);
    expect(inserts('nothing')).toEqual([]);
  });

  it('offers values that a plain word begins', () => {
    expect(inserts('err')).toEqual(['level:error ', 'upstream:"error page" ']);
    expect(inserts('-pay')).toEqual(['-upstream:payments ']);
  });

  it('offers the values of a field, those counted when they are there', () => {
    expect(inserts('status:')).toEqual(['status:200 ', 'status:500 ']);
    expect(inserts('x -status:50')).toEqual(['x -status:500 ']);
    expect(inserts('status:500,2')).toEqual(['status:500,200 ']);
    expect(inserts('status:', 7, [['404', 1]])).toEqual(['status:404 ']);
    expect(inserts('level:e')).toEqual(['level:error ']);
    expect(inserts('upstream:"err')).toEqual(['upstream:"error page" ']);
    expect(inserts('colour:r')).toEqual([]);
    expect(suggest(typedAt('status:5', 8) as never, KNOWN, null)[0]).toMatchObject({ lines: 2 });
  });

  it('takes the word at the caret, and nothing in quotes or in a query', () => {
    expect(inserts('sta payments', 3)).toEqual(['status: payments', 'http_status: payments']);
    expect(typedAt('"connection ref', 15)).toBeNull();
    expect(typedAt('{app="x"} |', 11)).toBeNull();
    expect(typedAt('a "b c" d', 9)).toMatchObject({ from: 8, needle: 'd' });
  });

  it('after a slash that begins the box offers the same, and puts it in place of both', () => {
    expect(inserts('/sta')).toEqual(['status:', 'http_status:']);
    expect(inserts('/status:5')).toEqual(inserts('status:5'));
    expect(typedAt('a /sta', 6)).toMatchObject({ needle: '/sta' });
  });

  it('takes the whole of a value in quotes, and only the one at the caret', () => {
    const quoted = 'upstream:"cache refresh done" x';
    expect(typedAt(quoted, 15)).toMatchObject({ from: 0, to: 29 });
    expect(typedAt('status:50,404 x', 9)).toMatchObject({ from: 0, to: 9, needle: '50' });
  });

  it('writes values that the box reads back', () => {
    for (const v of ['a b', 'x,y', 'say "hi"', 'C:\\x y', '>5', 'plain', '']) {
      const r = readBox(`upstream:${boxValue(v)}`, KNOWN);
      const [item] = r.kind === 'search' ? r.items : [];
      expect(item).toMatchObject({ as: 'field', values: [v] });
    }
  });
});
