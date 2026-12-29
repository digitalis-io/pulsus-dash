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
