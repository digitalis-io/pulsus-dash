import { describe, expect, it } from 'vitest';
import { goodQuery, VALUES } from '../../../test/logqlTexts';
import { mulberry32 } from '../../../test/random';
import { chipsOf } from './chips';
import { editQuery } from './edit';
import { lineRows, meaningOfAsk, type LineAsk, type LineKind } from './lineTexts';
import { readQuery } from './read';

const ask = (kind: LineKind, not: boolean, anyCase: boolean, ...texts: string[]): LineAsk => ({
  kind,
  not,
  anyCase,
  texts: texts.map((text) => ({ text })),
});
const rowsOf = (text: string, patterns?: ReadonlySet<string>) =>
  lineRows(readQuery(text), patterns);
/** A new row in a query, or in place of its `k`th. */
function write(text: string, a: LineAsk, k: number | null = null): string {
  const r = editQuery(text, {
    do: 'line',
    at: k === null ? null : (rowsOf(text)[k] ?? null),
    ask: a,
  });
  return r.ok ? r.text : r.reason;
}
/** What a row asks, without where its texts stood. */
const plain = (a: LineAsk | null | undefined) =>
  a && ask(a.kind, a.not, a.anyCase, ...a.texts.map((t) => t.text));

const Q = '{app="a"}';

// unit:line-texts (T09-029): each choice with its exact text, and read back as what was chosen.
describe('unit:line-texts', () => {
  it.each([
    [ask('text', false, false, 'time out'), '|= "time out"'],
    [ask('text', false, false, 'a', 'b', 'c'), '|= "a" or "b" or "c"'],
    [ask('text', true, false, 'a', 'b'), '!= "a" or "b"'],
    [ask('text', false, true, 'a', 'b'), '|~ "(?i)a" or "(?i)b"'],
    [ask('text', true, true, 'a.b'), '!~ `(?i)a\\.b`'],
    [ask('text', false, false, 'C:\\x'), '|= "C:\\\\x"'],
    [ask('text', false, false, '$HOME "x" `y`'), '|= "\\x24HOME \\"x\\" `y`"'],
    [ask('text', false, true, '$HOME'), '|~ "(?i)\\\\\\x24HOME"'],
    [ask('pattern', false, false, 'took \\d+'), '|~ `took \\d+`'],
    [ask('pattern', true, false, 'a|b', 'c+'), '!~ "a|b" or "c+"'],
    [ask('pattern', false, true, 'a|b'), '|~ "(?i)a|b"'],
    [ask('address', false, false, '10.0.0.0/8'), '|= ip("10.0.0.0/8")'],
    [ask('address', true, false, '10.0.0.1', '::1'), '!= ip("10.0.0.1") or ip("::1")'],
  ])('%j', (a, text) => {
    expect(write(Q, a)).toBe(`${Q} ${text}`);
    const [row] = rowsOf(`${Q} ${text}`);
    expect(plain(row?.ask)).toEqual(a);
    expect(row?.meaning).toBe(meaningOfAsk(a));
  });

  it('a pattern that reads like a text stays one as long as it is known to be', () => {
    const a = ask('pattern', false, true, 'timeout');
    const text = write(Q, a);
    expect(rowsOf(text)[0]?.ask?.kind).toBe('text');
    expect(plain(rowsOf(text, new Set([meaningOfAsk(a)]))[0]?.ask)).toEqual(a);
  });

  it.each([
    ['|> "a"', 'sign'],
    ['!> "a <_>"', 'sign'],
    ['|~ ip("10.0.0.1")', 'sign'],
    ['|= "$word"', 'variable'],
    ['|= word("a", "b")', 'words'],
    ['|= "a" or ip("10.0.0.1")', 'mixed'],
    ['|~ "(?i)a" or "b"', 'case'],
  ])('%s is by hand, and goes as a whole', (text, hand) => {
    const query = `${Q} ${text} |= "z"`;
    const [row] = rowsOf(query);
    expect(row).toMatchObject({ ask: null, hand, source: text, not: text.startsWith('!') });
    if (row === undefined) return;
    expect(editQuery(query, { do: 'remove', at: row })).toMatchObject({ text: `${Q} |= "z"` });
  });

  it('a new row goes before the parsers, behind the texts, and after what changes the line', () => {
    const a = ask('text', true, false, 'n');
    expect(write(`${Q} |= "x" | json | s="1"`, a)).toBe(`${Q} |= "x" != "n" | json | s="1"`);
    expect(write(`${Q} | keep a`, a)).toBe(`${Q} != "n" | keep a`);
    const later = `${Q} |= "x" | line_format "{{.m}}" |= "y" | json`;
    expect(write(later, a)).toBe(`${Q} |= "x" | line_format "{{.m}}" |= "y" != "n" | json`);
    expect(rowsOf(later).map((r) => r.changed)).toEqual([false, true]);
    expect(write(`${Q}\n  |= "x"\n  | json`, a)).toBe(`${Q}\n  |= "x"\n  != "n"\n  | json`);
    expect([write('', a), write('sum(x)', a), write('{a="b', a)]).toEqual([
      'needs-label',
      'metric',
      'unfinished',
    ]);
  });

  it('a changed row stays where it is, in its quotes, and the others as they are written', () => {
    const query = `${Q} | json |=  \`a\`  or "b" | keep s |= "c"`;
    const first = rowsOf(query)[0]?.ask;
    if (!first) throw new Error(query);
    const texts = (t: LineAsk['texts'], more: Partial<LineAsk> = {}) =>
      write(query, { ...first, texts: t, ...more }, 0);
    const rest = '| keep s |= "c"';
    const a = { text: 'a', was: 0 };
    const b = { text: 'b', was: 1 };
    expect(texts([{ ...a, text: 'x\\' }, b])).toBe(`${Q} | json |=  \`x\\\`  or "b" ${rest}`);
    expect(texts([{ ...a, text: 'x`' }, b])).toBe(`${Q} | json |=  "x\`"  or "b" ${rest}`);
    expect(texts([b])).toBe(`${Q} | json |=  "b" ${rest}`);
    expect(texts([a, b, { text: 'c' }])).toBe(`${Q} | json |=  \`a\`  or "b" or \`c\` ${rest}`);
    expect(texts([a, b], { kind: 'pattern', not: true })).toBe(
      `${Q} | json !~  \`a\`  or "b" ${rest}`,
    );
    // Behind `keep` it would be read as a condition of that.
    expect(write(query, ask('text', true, false, 'c'), 1)).toBe(
      `${Q} | json |=  \`a\`  or "b" != "c" | keep s`,
    );
  });
});

// prop:line-texts
describe('prop:line-texts', () => {
  const pick = <T>(r: () => number, from: readonly T[]): T =>
    from[Math.floor(r() * from.length)] as T;
  const LINES = [
    'x',
    'X a.b',
    'A|B',
    'say "hi"',
    'c:\\TEMP',
    'a`b',
    '$home',
    'two\nlines',
    'é🚀 500',
    '',
  ];
  const has = (a: LineAsk, line: string): boolean => {
    const flat = (s: string) => (a.anyCase ? s.toLowerCase() : s);
    return a.texts.some((t) => flat(line).includes(flat(t.text))) !== a.not;
  };
  /** As the source does it: by the sign and the strings alone. */
  const keeps = (query: string, k: number, line: string): boolean => {
    const s = readQuery(query).stages.filter((x) => x.kind === 'line')[k];
    if (s?.kind !== 'line') throw new Error(query);
    const found = s.values.some(({ text }) => {
      if (!s.op.endsWith('~')) return line.includes(text);
      const any = text.startsWith('(?i)');
      return new RegExp(any ? text.slice(4) : text, any ? 'is' : 's').test(line);
    });
    return found !== s.op.startsWith('!');
  };

  it('what is written is read back, keeps what the row says, and changes no other part', () => {
    const r = mulberry32(21);
    let changed = 0;
    for (let n = 0; n < 6000; n++) {
      const query = goodQuery(r);
      const rows = rowsOf(query);
      const k = r() < 0.5 && rows.length > 0 ? Math.floor(r() * rows.length) : null;
      const texts = Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(r, VALUES));
      const a = ask('text', r() < 0.5, r() < 0.5, ...texts);
      const e = editQuery(query, { do: 'line', at: k === null ? null : (rows[k] ?? null), ask: a });
      if (!e.ok) throw new Error(`${query}: ${e.reason}`);
      const after = rowsOf(e.text);
      const others = (text: string, mine: number | null, all = rowsOf(text)) =>
        [
          ...all.filter((_, j) => j !== mine).map((row) => row.source),
          ...chipsOf(text)
            .filter((c) => c.kind !== 'text')
            .map((c) => text.slice(c.from, c.to)),
        ].toSorted();
      // One that went before a `keep` has another place among the rows.
      const at = after.findIndex(
        (row, j) =>
          JSON.stringify(plain(row.ask)) === JSON.stringify(a) &&
          JSON.stringify(others(e.text, j)) === JSON.stringify(others(query, k)),
      );
      expect([query, e.text, a, at >= 0]).toEqual([query, e.text, a, true]);
      for (const line of LINES) {
        expect([e.text, line, keeps(e.text, at, line)]).toEqual([e.text, line, has(a, line)]);
      }
      if (k !== null) changed++;
    }
    expect(changed).toBeGreaterThan(1000);
  });
});
