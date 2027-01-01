// unit:line-parts (SRF-036, VL-030): the parts of a log line by their shape, what is lit in it, a terminal's codes, and what was
// found out of sight.
import { describe, expect, it, vi } from 'vitest';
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
    const lit = litOf([text('a.b'), { isPattern: true, anyCase: true, texts: ['x|y\\.'] }]);
    expect(said('A.B a.b aXxY. y', lit)).toEqual(['lit:a.b', 'lit:X', 'lit:x', 'lit:Y.']);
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
  it('a pattern lights what it finds; one that isn’t known lights nothing, nor keeps the others from it', () => {
    expect(said('x took 281ms, TOOK 3ms', litOf([pattern('(?i)took \\d+ms')]))).toEqual([
      'lit:took ',
      'number+lit:281ms',
      'lit:TOOK ',
      'number+lit:3ms',
    ]);
    for (const x of ['\\p{L}', '(?=a)', '((((a){10}){10}){10}){10}', '('])
      expect(litOf([pattern(x)])).toBeNull();
    expect(said('a b', litOf([pattern('\\p{L}'), text('b')]))).toEqual(['lit:b']);
  });

  it('what may stand around what is looked for isn’t lit', () => {
    for (const x of ['.*(failed|a\\.b).*', 'failed|a\\.b', '(?i).*?(FAILED|A\\.B)'])
      expect(said('x a.b aXb failed', litOf([pattern(x)]))).toEqual(['lit:a.b', 'bad+lit:failed']);
  });

  it('a line is searched up to a cut, and what reaches it isn’t lit', () => {
    const isLit = (n: number, lit: Lit | null, end = '') =>
      linePartsOf(`${'.'.repeat(n)}k1${end}`, lit).some((p) => p.lit);
    for (const lit of [litOf([text('k1')]), litOf([pattern('k1|k12')])]) {
      expect(isLit(19_990, lit, '2')).toBe(true);
      expect(isLit(19_998, lit, '2')).toBe(false);
      expect(isLit(19_998, lit)).toBe(true);
      expect(isLit(20_100, lit)).toBe(false);
    }
  });

  it('texts are lit first, whatever their length and the patterns beside them', () => {
    const long = 'at Object.<anonymous> (file.js:10:5) '.repeat(40);
    const lit = litOf([pattern('\\w+\\w{900}:'), text(long, 'k')]);
    expect(
      said(`${'a'.repeat(3_000)} k ${long}`, lit).filter((x) => x.includes('lit')).length,
    ).toBeGreaterThan(1);
  });

  it('one drawing has so much work and no more; the rest goes on in the next frames, what is in sight first', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    const lit = litOf([pattern('\\w+k')]);
    const line = (i: number) => `${'a '.repeat(4_000)}${String(i)}k`;
    const isLit = (i: number) => linePartsOf(line(i), lit, true).some((p) => p.lit);
    const n = 400;
    const first = Array.from({ length: n }, (_, i) => i).filter(isLit);
    expect(first.length).toBeGreaterThan(10);
    expect(first.length).toBeLessThan(n);
    const woken: number[] = [];
    for (let i = 0; i < n; i++) {
      const el = { getBoundingClientRect: () => ({ top: 20 * (i - 300), bottom: 20 * (i - 299) }) };
      lit?.later(line(i), el, () => woken.push(i));
    }
    expect(frames).toHaveLength(1);
    while (frames.length > 0) frames.shift()?.(0);
    expect(woken).toHaveLength(n - first.length);
    expect(woken[0]).toBe(300);
    expect(woken.slice(0, 20).every((i) => i >= 300)).toBe(true);
    expect(isLit(200)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('one loop of frames, whoever goes and comes, and what is done is known when it is drawn', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    const el = { getBoundingClientRect: () => ({ top: 0, bottom: 20 }) };
    const lit = litOf([pattern('\\w+k')]);
    const costly = `${'a '.repeat(9_000)}`;
    // All of a drawing's work is done.
    for (let i = 0; i < 40; i++) linePartsOf(`${costly}${String(i)}`, lit);
    const line = (i: number) => `x${String(i)}k`;
    for (let jump = 0; jump < 30; jump++) {
      linePartsOf(line(jump), lit);
      const off = lit?.later(line(jump), el, () => undefined);
      expect(off).toBeDefined();
      off?.();
    }
    expect(frames).toHaveLength(1);
    const lines = Array.from({ length: 3_000 }, (_, i) => line(100 + i));
    for (const x of lines) linePartsOf(x, lit);
    const drawn = new Set<string>();
    const woken: string[] = [];
    for (const x of lines) lit?.later(x, el, () => woken.push(x));
    while (frames.length > 0) {
      frames.shift()?.(0);
      // As React does: drawn after the frame, with nothing else done in between.
      for (const x of woken.splice(0)) {
        const places = lit?.placesIn(x);
        if (places?.length === 1) drawn.add(x);
      }
    }
    expect(drawn.size).toBe(3_000);
    vi.unstubAllGlobals();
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
