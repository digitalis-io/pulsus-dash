// unit:line-parts (SRF-036, VL-030): the parts of a log line by their shape, what is lit in it, a terminal's codes, and what was
// found out of sight.
import { describe, expect, it } from 'vitest';
import { foundBeyond, linePartsOf, litOf, type Lit, type LitAsk } from './lineParts';

const E = '\u001b';
const text = (...texts: string[]): LitAsk => ({ isPattern: false, anyCase: false, texts });
/** `kind:text` of each part that has a kind, a colour or a light; a code as `code`. */
const said = (line: string, lit: Lit | null = null) =>
  linePartsOf(line, lit).flatMap((p) => {
    const of = [p.code && 'code', p.kind, p.ink && `ink${String(p.ink)}`, p.lit && 'lit'].filter(
      Boolean,
    );
    return of.length === 0 ? [] : [`${of.join('+')}:${p.code === true ? '' : p.text}`];
  });

describe('unit:line-parts', () => {
  it.each([
    [
      'logfmt',
      'ts=2027-01-01T10:00:00.1Z msg="retrying charge" took=281ms order=o-77 failed',
      [
        'key:ts',
        'time:2027-01-01T10:00:00.1Z',
        'key:msg',
        'value:"retrying charge"',
        'key:took',
        'number:281ms',
        'key:order',
        'value:o-77',
        'bad:failed',
      ],
    ],
    [
      'JSON',
      '{"level":"warn","took_ms":-1.5}',
      ['key:"level"', 'value:"warn"', 'key:"took_ms"', 'number:-1.5'],
    ],
    [
      'an access log',
      '10.4.2.1 - - [01/Jan/2027:13:39:12 +0000] "GET /a HTTP/1.1" 502 31',
      [
        'value:10.4.2.1',
        'time:[01/Jan/2027:13:39:12 +0000]',
        'value:"GET /a HTTP/1.1"',
        'bad:502',
        'number:31',
      ],
    ],
    ['a date with strokes', '2027/01/01 - 13:56:15 up', ['time:2027/01/01 - 13:56:15']],
    [
      'a time alone',
      '13:56:15.123 up 4bf92f3577b34da6',
      ['time:13:56:15.123', 'value:4bf92f3577b34da6'],
    ],
    ['plain words', 'Starting in namespace shop', []],
  ])('%s', (_, line, want) => {
    expect(said(line)).toEqual(want);
  });

  it('texts and patterns are lit, each with its capitals; one that isn’t understood is not', () => {
    const lit = litOf([text('a.b'), { isPattern: true, anyCase: true, texts: ['x+'] }]);
    expect(said('A.B a.b aXx', lit)).toEqual(['lit:a.b', 'lit:Xx']);
    expect(litOf([{ isPattern: true, anyCase: false, texts: ['('] }])).toBeNull();
    expect(litOf([text('')])).toBeNull();
    // Across parts.
    expect(said('took=281ms', litOf([text('k=28')]))).toEqual([
      'key:too',
      'key+lit:k',
      'lit:=',
      'number+lit:28',
      'number:1ms',
    ]);
  });

  const pattern = (...texts: string[]): LitAsk => ({ isPattern: true, anyCase: false, texts });
  it('a pattern that the browser could take for ever over lights nothing, nor keeps the others from it', () => {
    for (const x of ['(a+)+$', '(\\w+\\s?)+:', '(a|aa)+$', '.*a.*b.*c'])
      expect(litOf([pattern(x)])).toBeNull();
    expect(said(`${'a'.repeat(40)}! b`, litOf([pattern('(a+)+$'), text('b')]))).toEqual(['lit:b']);
  });

  it('a pattern is looked for as far as its work is bounded, a text further', () => {
    const at = (n: number) => `${'.'.repeat(n)}k1`;
    const isLit = (line: string, lit: Lit | null) => linePartsOf(line, lit).some((p) => p.lit);
    expect(isLit(at(1_900), litOf([pattern('k\\d+')]))).toBe(true);
    expect(isLit(at(2_100), litOf([pattern('k\\d+')]))).toBe(false);
    expect(isLit(at(2_100), litOf([text('k1')]))).toBe(true);
    expect(isLit(at(20_100), litOf([text('k1')]))).toBe(false);
    // What may stand before and after it isn't what is looked for.
    expect(said('an error 1', litOf([pattern('.*error.*')]))).toEqual([
      'bad+lit:error',
      'number:1',
    ]);
  });

  it('a run without a gap isn’t gone through again from each of its letters', () => {
    const key = (n: number) => said(`${'k'.repeat(n)}=1`)[0];
    expect(key(100)).toBe(`key:${'k'.repeat(100)}`);
    // Longer ones are no names; the end of one doesn't count for one either.
    expect(key(101)).toBe('number:1');
    expect(said(`x ${'\\"'.repeat(3)}`)).toEqual([]);
  });

  it('of thousands of a terminal’s codes only so many are parts, and the rest is one', () => {
    const line = `${E}[31ma${E}[0m`.repeat(20_000);
    for (const [isWhole, most] of [
      [false, 500],
      [true, 5_000],
    ] as const) {
      const parts = linePartsOf(line, null, isWhole);
      expect(parts.length).toBeLessThan(most);
      expect(parts.map((p) => p.text).join('')).toBe(line);
    }
  });

  it('a terminal’s codes stay in the text, unseen and never lit, and plain text has their colour', () => {
    const line = `${E}[32mINFO${E}[0m [GIN] ${E}[1;31mdown${E}[39m ${E}[38;5;4mx${E}[K 31`;
    expect(said(line, litOf([text('31')]))).toEqual([
      'code:',
      'ink2:INFO',
      'code:',
      'code:',
      'ink1:down',
      'code:',
      'code:',
      'code:',
      'number+lit:31',
    ]);
  });

  it('whatever the line, its parts make it again, and there are few of them', () => {
    const lit = litOf([text('a', '1')]);
    for (const line of [
      '',
      '"',
      '\\"="',
      `${E}[`,
      `${E}[3`,
      'a="b',
      '{"a":{"b":[1,2]}}',
      '1 '.repeat(3_000),
      'a=1 '.repeat(9_000),
      `"${'\\'.repeat(5_000)}`,
      `${E}[31m`.repeat(9),
    ]) {
      const parts = linePartsOf(line, lit);
      expect(parts.map((p) => p.text).join('')).toBe(line);
      expect(parts.length).toBeLessThan(200);
    }
  });

  it('a line of which all shows has its parts to the end', () => {
    const line = JSON.stringify(
      Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${String(i)}`, i])),
    );
    const last = (isWhole: boolean) =>
      linePartsOf(line, null, isWhole).findLast((p) => p.kind === 'key')?.text;
    expect(last(true)).toBe('"k59"');
    expect(last(false)).not.toBe('"k59"');
    expect(
      linePartsOf(line, null, true)
        .map((p) => p.text)
        .join(''),
    ).toBe(line);
  });

  it('what was found out of sight is shown with its surroundings; what is in sight is not', () => {
    const line = `${E}[32m${'x'.repeat(100)} the request had a timeout after three tries`;
    const parts = linePartsOf(line, litOf([text('timeout')]));
    expect(foundBeyond(parts, 80)).toEqual({
      before: 'request had a ',
      lit: 'timeout',
      after: ' after three t',
    });
    expect(foundBeyond(parts, 126)).toBeNull();
    expect(foundBeyond(linePartsOf(line, null), 80)).toBeNull();
  });
});
