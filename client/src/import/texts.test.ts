/**
 * Text boxes (#888 D5; SRF-017): one is a text variable where every query uses it in a way that a text can be sent,
 * and gives the source's answer with its saved text. Else its text is written in, and the report says so.
 */
import { expect, it } from 'vitest';
import { checkBoardSpec } from '../boards/spec';
import type { DataPanelSpec } from '../api/types';
import { convertBoard, variableQuestions } from './convert';
import { readSource } from './read';

type Json = Record<string, unknown>;
const box = (value: string, more: Json = {}): Json => ({
  name: 'q',
  type: 'textbox',
  label: 'Search',
  query: value,
  current: { value },
  ...more,
});

async function convert(texts: readonly string[], v: Json, more: Json = {}, others: Json[] = []) {
  const logs = texts.some((x) => x.includes('|'));
  const source = {
    title: 'T',
    schemaVersion: 39,
    templating: { list: [v, ...others] },
    panels: texts.map((expr, id) => ({
      id,
      title: 'Lines with $q',
      type: 'timeseries',
      gridPos: { x: 0, y: 8 * id, w: 12, h: 8 },
      datasource: logs ? { type: 'loki', uid: 'l' } : { type: 'prometheus', uid: 'm' },
      targets: [{ refId: 'A', expr }],
      ...more,
    })),
  };
  const r = await readSource(JSON.stringify(source));
  if (!r.ok) throw new Error(r.code);
  const [b] = convertBoard(r.board, new Map(others.map((o) => [String(o['name']), ['a']])));
  if (b === undefined) throw new Error('no board');
  expect(checkBoardSpec(b.spec)).toEqual([]);
  const panels = b.spec.panels as DataPanelSpec[];
  return {
    def: b.spec.variables?.find((x) => x.name === 'q') ?? null,
    texts: panels.map((p) => p.query?.text),
    titles: panels.map((p) => p.title),
    minStep: panels[0]?.minStep,
    codes: b.report.variables[0]?.notes.map((n) => n.code),
    exact: b.report.verdicts.exact === panels.length,
    asked: variableQuestions(r.board, new Map()).map((q) => q.vars),
  };
}
const Q = { name: 'q', label: 'Search', kind: 'text' };
const lines = (stage: string): string => `sum(count_over_time({app="a"} ${stage} [5m]))`;

it('a pattern where every use is one', async () => {
  const texts = [lines('|~ "(?i)$q"'), lines('!~ `$q`')];
  expect(await convert(texts, box('time.*out'))).toMatchObject({
    def: { ...Q, default: ['time.*out'], pattern: true },
    texts,
    titles: ['Lines with $q', 'Lines with $q'],
    codes: [],
    exact: true,
  });
  const metric = 'sum(up{pod=~".*$q.*"})';
  expect(await convert([metric], box('a'))).toMatchObject({
    def: { ...Q, default: ['a'], pattern: true },
    texts: [metric],
    exact: true,
  });
});

it('plain where none is', async () => {
  const texts = [lines('|= "$q"'), lines('!= "x $q"'), lines('| json | user="$q"')];
  const r = await convert(texts, box('$5 (a|b)'));
  expect(r).toMatchObject({ def: { ...Q, default: ['$$5 (a|b)'] }, texts, codes: [], exact: true });
  expect(r.def).not.toHaveProperty('pattern');
});

it('an empty box has no default', async () => {
  const r = await convert([lines('|= "$q"')], box(''));
  expect([r.def, r.exact]).toEqual([Q, true]);
});

it.each([
  ['both', [lines('|= "$q"'), lines('|~ "$q"')], 'a', lines('|= "a"')],
  ['a stage that takes no value', [lines('| line_format "$q"')], 'a', lines('| line_format "a"')],
  ['a class', [lines('|~ "[$q]"')], 'a', lines('|~ "[a]"')],
  ['a pattern with an end missing', [lines('|~ "$q"')], 'a(', lines('|~ "a("')],
  ['alternatives in a longer pattern', [lines('|~ "x$q"')], 'a|b', lines('|~ "xa|b"')],
  ['201 characters', [lines('|= "$q"')], 'x'.repeat(201), lines(`|= "${'x'.repeat(201)}"`)],
  ['a control', [lines('|= "$q"')], 'a\tb', lines('|= "a\\tb"')],
  ['a range of a log query', ['sum(count_over_time({a="b"} |= "x" [$q]))'], '5m', undefined],
])('%s: the text is written in, as said', async (_name, texts, value, first) => {
  const r = await convert(texts, box(value));
  expect([r.def, r.codes, r.exact]).toEqual([null, ['varText'], false]);
  expect(r.texts[0]).toBe(first ?? texts[0]?.replace('$q', value));
});

const re = (body: string, quote = '`'): string => lines(`|~ ${quote}${body}${quote}`);

it.each([
  // What the source has around the text reaches into it, or it out of its place: whatever is typed.
  ['a quantifier', re('$q+'), 'ab'],
  ['a quantifier after one character', re('$q*'), 'a'],
  ['a count', re('${q}{2}x'), 'ab'],
  ['a quantifier after flags', re('$q(?i)?x'), 'ab'],
  ['a count with a range', re('${q}{1,}'), 'ab'],
  ['a count of its own', re('[a-z]{$q}'), '2'],
  ['a class that has a named one', re('[[:digit:]$q]'), 'a'],
  ['a class that opens with ]', re('[]$q]'), 'a'],
  ['a brace beside it', re('\\{$q\\}'), 'a'],
  ['an escape', re('\\$q'), 'd'],
  ['an escape of a byte', re('\\x$q'), '41'],
  ['an escape of a class', re('\\p$q'), 'L'],
  ['an octal escape', re('\\0$q'), '12'],
  ['a quoted run', re('\\Q$q\\E'), 'a.b'],
  ['the head of a group', re('(?$q:a)'), 'i'],
  ['the name of a group', re('(?P<$q>a)'), 'i'],
  // What the text has, by itself.
  ['flags', re('$q.*timeout'), '(?i)err'],
  ['flags in the middle', re('x$q'), 'a(?i)b'],
  ['a count at its start', re('a$q'), '{2}'],
  ['the start of a count', re('$q}'), 'a{2'],
  ['a brace that stays open', re('a{2}$q'), '{x'],
  ['the start of an escape', re('${q}1'), '\\x4'],
  ['alternatives after a class', re('x$q'), '[](]a|b'],
])('%s: written in, as the source does', async (_name, text, value) => {
  const r = await convert([text], box(value));
  expect([r.def, r.codes, r.exact]).toEqual([null, ['varText'], false]);
  const body = /`(.*)`/.exec(text)?.[1]?.replace(/\$(q|\{q\})/, () => value) ?? '';
  expect(r.texts[0]).toBe(re(body.replaceAll('\\', '\\\\'), '"'));
});

it.each([
  ['(?i)$q', 'err'],
  ['(?i)$q', '(?i:err)'],
  ['x$q', '(a|b)(?:(?i)c)'],
  ['^${q}$', 'a{2}b+'],
  ['[a-z]$q', '[|)]'],
  ['\\($q', 'a'],
  ['\\x41$q', '1'],
  ['($q)*', 'ab'],
])('`%s` with %s stays', async (body, value) => {
  const r = await convert([re(body)], box(value));
  expect(r).toMatchObject({ def: { pattern: true }, texts: [re(body)], codes: [], exact: true });
});

it('beside another text, each by what the other has', async () => {
  const w = { ...box('+'), name: 'w' };
  const r = await convert([re('$q$w')], box('ab'), {}, [w]);
  expect([r.def, r.exact, r.texts]).toEqual([null, false, [re('ab+', '"')]]);
  const both = await convert([re('$q$w')], box('ab'), {}, [{ ...w, current: { value: 'c' } }]);
  expect([both.def?.pattern, both.texts]).toEqual([true, [re('$q$w')]]);
});

it('the format that escapes the text: a plain text, sent as one', async () => {
  for (const ref of ['${q:regex}', '[[q:regex]]']) {
    const r = await convert([re(ref)], box('a.b'));
    expect(r).toMatchObject({ texts: [re('${q}')], codes: [], exact: true });
    expect(r.def).toEqual({ ...Q, default: ['a.b'] });
  }
  const eq = await convert([re('x${q:regex}y'), lines('|= "$q"')], box('a|b'));
  expect([eq.def, eq.exact]).toEqual([{ ...Q, default: ['a|b'] }, true]);
});

it.each([
  ['with a bare one in a pattern', [re('${q:regex}'), re('$q')], '"a\\\\.b"'],
  ['after a flag that a plain text doesn’t follow', [re('(?i)${q:regex}')], '"(?i)a\\\\.b"'],
  ['before a quantifier', [re('${q:regex}+')], '"a\\\\.b+"'],
])('the escaped text %s is written in', async (_name, texts, body) => {
  const r = await convert(texts, box('a.b'));
  expect([r.def, r.codes, r.exact]).toEqual([null, ['varText'], false]);
  expect(r.texts[0]).toBe(lines(`|~ ${body}`));
});

it('the escaped text where texts are compared is written in', async () => {
  const r = await convert([lines('|= `${q:regex}`')], box('a.b'));
  expect([r.def, r.exact, r.texts]).toEqual([null, false, [lines('|= "a\\\\.b"')]]);
});

it.each(['pipe', 'glob', 'raw'])('the format %s writes one text as it is', async (f) => {
  const r = await convert([re(`\${q:${f}}`)], box('a.b'));
  expect(r).toMatchObject({ def: { default: ['a.b'], pattern: true }, exact: true });
});

it('a string in double quotes reads the escapes of the text too', async () => {
  // The source's string is "\\d+", the expression \d+.
  const r = await convert([re('$q', '"')], box('\\\\d+'));
  expect([r.def, r.exact, r.texts]).toEqual([null, false, [re('\\\\d+', '"')]]);
  const eq = await convert([lines('|= "$q"')], box('say "x"'));
  expect([eq.def, eq.exact]).toEqual([null, false]);
  // Between backquotes it is itself.
  expect((await convert([re('$q')], box('\\\\d+'))).def).toMatchObject({ pattern: true });
});

it('after a backslash of the string’s own the text is written in as the source does', async () => {
  const r = await convert([re('\\\\$q', '"')], box('\\\\d'));
  expect([r.def, r.codes, r.exact, r.texts]).toEqual([
    null,
    ['varText'],
    false,
    [re('\\\\\\\\d', '"')],
  ]);
  const one = await convert([re('\\$q', '"')], box('\\d'));
  expect([one.def, one.exact, one.texts]).toEqual([null, false, [re('\\\\d', '"')]]);
  expect((await convert([re('\\$q', '"')], box('$q'))).exact).toBe(false);
});

it('alternatives alone in a pattern stay', async () => {
  expect((await convert([lines('|~ "$q"')], box('a|b'))).def).toMatchObject({ pattern: true });
});

it('outside strings: a number or a duration stays, another text is written in', async () => {
  const over = 'sum(up) > $q';
  expect(await convert([over], box('5'))).toMatchObject({
    def: { ...Q, default: ['5'] },
    texts: [over],
    exact: true,
  });
  expect(await convert([over], box('a b'))).toMatchObject({
    def: null,
    texts: ['sum(up) > a b'],
    codes: ['varText'],
  });
  expect((await convert([over, 'sum(up{a=~"$q"})'], box('5'))).def).toBeNull();
});

it('a minimum step that is a text stays one', async () => {
  const r = await convert(['sum(rate(up[$__rate_interval]))'], box('2m'), { interval: '$q' });
  expect([r.def, r.minStep]).toEqual([{ ...Q, default: ['2m'] }, '$q']);
});

it('another variable’s list is asked for with the text, as a pattern where it is one', async () => {
  const pod = {
    name: 'pod',
    type: 'query',
    query: 'label_values(up{job=~"$q"}, pod)',
    current: { value: 'a' },
  };
  const r = await convert(['sum(up{pod="$pod"})'], box('w.*'), {}, [pod]);
  expect(r.def).toEqual({ ...Q, default: ['w.*'], pattern: true });
  expect(r.asked).toEqual([{ q: { all: '(?:w.*)' } }]);
});

it('one that no query uses is left out', async () => {
  const r = await convert(['sum(up)'], box('a'));
  expect([r.def, r.codes, r.exact]).toEqual([null, ['varUnused'], true]);
});
