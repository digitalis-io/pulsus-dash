import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../../test/random';
import { anyText } from '../../../test/traceqlTexts';
import { lexTraceQL } from './lexer';

const words = (text: string): [string, string][] =>
  lexTraceQL(text)
    .filter((t) => t.kind !== 'space')
    .map((t) => [t.kind, text.slice(t.from, t.to)]);

const kinds = (text: string): string =>
  words(text)
    .map(([k]) => k)
    .join(' ');

// unit:traceql-lex (T09-003): the tokens of TraceQL.
describe('unit:traceql-lex', () => {
  it('a condition, a joiner and a duration', () => {
    expect(words('{ span.a.b >= 500 && duration > 1.5s }')).toEqual([
      ['lbrace', '{'],
      ['ident', 'span.a.b'],
      ['op', '>='],
      ['number', '500'],
      ['op', '&&'],
      ['ident', 'duration'],
      ['op', '>'],
      ['duration', '1.5s'],
      ['rbrace', '}'],
    ]);
  });

  it('strings: a raw one holds a quote; one without an end runs to the end of the line', () => {
    expect(words('`a"b`')).toEqual([['string', '`a"b`']]);
    expect(lexTraceQL('"ab')).toEqual([{ kind: 'string', from: 0, to: 3, closed: false }]);
    expect(lexTraceQL('"a\\"b"')[0]).toMatchObject({ kind: 'string', to: 6, closed: true });
    expect(lexTraceQL('"a\n"')[0]).toMatchObject({ kind: 'string', to: 2, closed: false });
  });

  it('keys with a minus or a slash are one token, a key in quotes follows its dot', () => {
    expect(words('span.a-b/c-1=1')).toEqual([
      ['ident', 'span.a-b/c-1'],
      ['op', '='],
      ['number', '1'],
    ]);
    expect(words('resource."a b" ."c"')).toEqual([
      ['ident', 'resource.'],
      ['string', '"a b"'],
      ['ident', '.'],
      ['string', '"c"'],
    ]);
    expect(words('trace:duration-5')).toEqual([
      ['ident', 'trace:duration'],
      ['op', '-'],
      ['number', '5'],
    ]);
  });

  it('numbers and durations, also of several units', () => {
    expect(words('5 .99 1h30m 2µs 604ms 1m1.5s 5min')).toEqual([
      ['number', '5'],
      ['number', '.99'],
      ['duration', '1h30m'],
      ['duration', '2µs'],
      ['duration', '604ms'],
      ['duration', '1m'],
      ['duration', '1.5s'],
      ['duration', '5m'],
      ['ident', 'in'],
    ]);
  });

  it('the longest operator first, and variables', () => {
    expect(words('!~=~!==>><<!~||||').map(([, w]) => w)).toEqual([
      '!~',
      '=~',
      '!=',
      '=',
      '>>',
      '<<',
      '!~',
      '||',
      '||',
    ]);
    expect(kinds('$a ${b} $1 #')).toBe('variable variable error number error');
  });

  it('every character is in one token, whatever the text', () => {
    const r = mulberry32(11);
    for (let n = 0; n < 2000; n++) {
      const text = anyText(r);
      let at = 0;
      for (const t of lexTraceQL(text)) {
        expect(t.from).toBe(at);
        expect(t.to).toBeGreaterThan(at);
        at = t.to;
      }
      expect(at).toBe(text.length);
    }
  });
});
