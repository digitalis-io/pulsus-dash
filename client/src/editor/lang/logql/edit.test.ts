import { describe, expect, it } from 'vitest';
import { editQuery, type Edit, type EditResult, type FieldRef } from './edit';

const label = (name: string): FieldRef => ({ name, source: 'label', parsers: [] });
const meta = (name: string): FieldRef => ({ name, source: 'metadata', parsers: [] });
const inQuery = (name: string): FieldRef => ({ name, source: 'query', parsers: [] });
const json = (name: string): FieldRef => ({ name, source: 'line', parsers: ['json'] });
const both = (name: string): FieldRef => ({ name, source: 'line', parsers: ['json', 'logfmt'] });

const only = (field: FieldRef, ...values: string[]): Edit => ({ do: 'only', field, values });
const not = (field: FieldRef, ...values: string[]): Edit => ({ do: 'not', field, values });
const onlyAny = (field: FieldRef, ...values: string[]): Edit => ({
  do: 'only',
  field,
  values,
  anyCase: true,
});
const notAny = (field: FieldRef, ...values: string[]): Edit => ({
  do: 'not',
  field,
  values,
  anyCase: true,
});
const text = (...values: string[]): Edit => ({ do: 'text', values });
const noText = (...values: string[]): Edit => ({ do: 'text', values, not: true });

/** The new text with what is new in it between « and », or the refusal. */
function lit(r: EditResult): string {
  if (!r.ok) return `refused: ${r.reason}`;
  let out = '';
  let at = 0;
  for (const s of r.stretches) {
    out += `${r.text.slice(at, s.from)}«${r.text.slice(s.from, s.to)}»`;
    at = s.to;
  }
  return out + r.text.slice(at);
}
/** The names that labels have here. */
const LABELS = { labels: ['app', 'pod', 'level'] };
const edit = (before: string, ...edits: Edit[]) => lit(editQuery(before, edits, LABELS));
/** Two changes side by side are one stretch. */
const tidy = (s: string) => s.replaceAll('««', '«').replaceAll('»«', '');

describe('unit:logql-reader edit', () => {
  it.each<[string, Edit, string, string]>([
    // Where a field goes.
    ['a label', only(label('pod'), 'a'), '{app="shop"}', '{app="shop"«, pod="a"»}'],
    ['a label, none yet', only(label('app'), 'a'), '', '«{app="a"}»'],
    ['a label into {}', only(label('app'), 'a'), '{ }', '{«app="a"» }'],
    ['a label, comma there', only(label('pod'), 'a'), '{app="shop",}', '{app="shop"«, pod="a"»,}'],
    [
      'a label named as a stage',
      only(label('json'), 'a'),
      '{app="shop"}',
      '{app="shop"«, json="a"»}',
    ],
    ['metadata', only(meta('level'), 'error'), '{app="shop"}', '{app="shop"}« | level="error"»'],
    [
      'a field of the query',
      only(inQuery('s'), '5'),
      '{app="shop"} | json',
      '{app="shop"} | json« | s="5"»',
    ],
    ['a field of the line', only(json('s'), '5'), '{app="shop"}', '{app="shop"}« | json | s="5"»'],
    [
      'its parser is there',
      only(json('s'), '5'),
      '{app="shop"} | json |= "x"',
      '{app="shop"} | json |= "x"« | s="5"»',
    ],
    [
      'two parsers',
      only(both('s'), '5'),
      '{app="shop"} | json',
      '{app="shop"} | json« | logfmt | s="5"»',
    ],
    [
      'the parser takes others',
      only(json('s'), '5'),
      '{app="shop"} | json t="t"',
      '{app="shop"} | json t="t"« | json | s="5"»',
    ],
    [
      'a parser gives the name to something else',
      only(json('s'), '5'),
      '{app="shop"} | json s="a.s"',
      '{app="shop"} «| json | s="5" »| json s="a.s"',
    ],
    [
      'another line since',
      only(json('s'), '5'),
      '{app="shop"} | json | line_format "x"',
      '{app="shop"} | json | line_format "x"« | json | s="5"»',
    ],
    [
      'named as a stage',
      only(json('pattern'), 'x'),
      '{app="shop"}',
      '{app="shop"}« | json | (pattern="x")»',
    ],
    [
      'a label set by a stage',
      only(label('app'), 'x'),
      '{app="shop"} | label_format app=pod',
      '{app="shop"} | label_format app=pod« | app="x"»',
    ],
    [
      'before what is being typed',
      only(meta('l'), 'x'),
      '{app="shop"} | json | st',
      '{app="shop"} | json« | l="x"» | st',
    ],
    [
      'on a line of its own',
      only(meta('l'), 'x'),
      '{app="shop"}\n  | json\n',
      '{app="shop"}\n  | json«\n  | l="x"»\n',
    ],

    // Only.
    [
      'only, instead of another',
      only(json('s'), '5'),
      '{app="shop"} | json | s = "4" # x',
      '{app="shop"} | json | s = «"5"» # x',
    ],
    [
      'only, instead of many',
      only(meta('s'), '5'),
      '{app="shop"} | s!="1" and t="2" | s>3',
      '{app="shop"} | s«=»«"5"» and t="2"«»',
    ],
    [
      'only several',
      only(meta('s'), 'a.b', 'c'),
      '{app="shop"} | s="1"',
      '{app="shop"} | s«=~»«"a\\\\.b|c"»',
    ],
    ['only several labels', only(label('app'), 'a', 'b'), '{app="shop"}', '{app«=~»«"a|b"»}'],
    [
      'only, as it is',
      only(meta('s'), 'b', 'a'),
      '{app="shop"} | s=~`a|b`',
      '{app="shop"} | s=~`a|b`',
    ],
    [
      'only, joined by or',
      only(meta('s'), '3'),
      '{app="shop"} | s="1" or s="2"',
      '{app="shop"} | «s="3"»',
    ],
    [
      'only nothing',
      only(meta('s')),
      '{app="shop"} | s="1" | s>2 | t="1"',
      '{app="shop"}«» | t="1"',
    ],
    [
      'only, before its parser',
      only(json('s'), '5'),
      '{app="shop"} | s="1"',
      '{app="shop"}«« | json | s="5"»',
    ],
    [
      'a label also asked after the selector',
      only(label('app'), 'a'),
      '{app="shop"} | app!="b"',
      '{app=«"a"»}«»',
    ],

    // Not.
    ['not', not(json('s'), '5'), '{app="shop"}', '{app="shop"}« | json | s!="5"»'],
    [
      'not another',
      not(meta('s'), '6'),
      '{app="shop"} | s!="5"',
      '{app="shop"} | s!="5"« | s!="6"»',
    ],
    ['not several', not(meta('s'), '6', '7'), '{app="shop"}', '{app="shop"}« | s!~"6|7"»'],
    [
      'not, one of those asked for',
      not(meta('s'), 'a'),
      '{app="shop"} | s=~"a|b"',
      '{app="shop"} | s«=»«"b"»',
    ],
    [
      'not the one asked for',
      not(meta('s'), 'a'),
      '{app="shop"} | s="a"',
      '{app="shop"} | s«!=»"a"',
    ],
    ['not, out already', not(meta('s'), 'a'), '{app="shop"} | s="b"', '{app="shop"} | s="b"'],
    ['not twice', not(meta('s'), 'a'), '{app="shop"} | s!~"a|b"', '{app="shop"} | s!~"a|b"'],
    [
      'not, beside a pattern',
      not(meta('s'), 'a'),
      '{app="shop"} | s=~"a.*"',
      '{app="shop"} | s=~"a.*"« | s!="a"»',
    ],
    ['not a label', not(label('pod'), 'a'), '{app="shop"}', '{app="shop"«, pod!="a"»}'],

    // Ranges.
    [
      'a range',
      {
        do: 'range',
        field: json('s'),
        bounds: [
          { op: '>=', value: 500 },
          { op: '<', value: 600 },
        ],
      },
      '{app="shop"}',
      '{app="shop"}« | json | s>=500 and s<600»',
    ],
    [
      'another range',
      {
        do: 'range',
        field: meta('s'),
        bounds: [
          { op: '>=', value: 400 },
          { op: '<=', value: 599 },
        ],
      },
      '{app="shop"} | s>=500 and s<600',
      '{app="shop"} | s>=«400» and s«<=»«599»',
    ],
    [
      'one end less',
      { do: 'range', field: meta('s'), bounds: [{ op: '>=', value: 500 }] },
      '{app="shop"} | s>=500 and s<600',
      '{app="shop"} | s>=500«»',
    ],
    [
      'instead of a value',
      { do: 'range', field: meta('d'), bounds: [{ op: '>', value: '1.5s' }] },
      '{app="shop"} | d="1s" | d!="2s"',
      '{app="shop"}«» | d!="2s"« | d>1.5s»',
    ],
    [
      'of a label',
      { do: 'range', field: label('port'), bounds: [{ op: '>=', value: 80 }] },
      '{app="shop"}',
      '{app="shop"}« | port>=80»',
    ],

    // Texts.
    ['a text', text('x'), '{app="shop"} | json', '{app="shop"}« |= "x"» | json'],
    [
      'another text',
      text('y', 'z'),
      '{app="shop"} |= "x" | json',
      '{app="shop"} |= "x"« |= "y" |= "z"» | json',
    ],
    [
      'a text of a changed line',
      text('x'),
      '{app="shop"} | json | line_format "x"',
      '{app="shop"} | json | line_format "x"« |= "x"»',
    ],
    [
      'a text, before a label that would take it',
      noText('x'),
      '{app="shop"} | unpack | keep a',
      '{app="shop"} | unpack« != "x"» | keep a',
    ],
    ['the same text', text('x'), '{app="shop"} |= `x`', '{app="shop"} |= `x`'],
    ['the text left out before', text('x'), '{app="shop"} != "x"', '{app="shop"} «|=» "x"'],
    ['no text', noText('x "y"'), '{app="shop"}', '{app="shop"}« != "x \\"y\\""»'],

    // Beside `keep` and `drop`, which would read `!= "x"` after them as a condition of their last label.
    [
      'a text left out, asked for after a keep',
      noText('x'),
      '{app="shop"} | keep a |= "x"',
      '{app="shop"} «!= "x" »| keep a«»',
    ],
    [
      'the condition between goes',
      only(meta('s')),
      '{app="shop"} | drop a | s="1" != "x" !~ "y"',
      '{app="shop"} «!= "x" !~ "y" »| drop a«»',
    ],

    // Fields that a stage takes away.
    [
      'a field that is renamed',
      only(json('s'), '5'),
      '{app="shop"} | json | label_format t=s',
      '{app="shop"} | json «| s="5" »| label_format t=s',
    ],
    [
      'a field that is dropped',
      not(json('s'), '5'),
      '{app="shop"} | json\n| drop s |= "x"',
      '{app="shop"} | json\n«| s!="5"\n»| drop s |= "x"',
    ],
    [
      'a field that isn’t kept',
      only(json('s'), '5'),
      '{app="shop"} | json | keep m, t="1"',
      '{app="shop"} | json «| s="5" »| keep m, t="1"',
    ],
    [
      'kept only with a value',
      only(json('s'), '5'),
      '{app="shop"} | json | keep s="1"',
      '{app="shop"} | json «| s="5" »| keep s="1"',
    ],
    [
      'kept',
      only(json('s'), '5'),
      '{app="shop"} | json | keep m, s',
      '{app="shop"} | json | keep m, s« | s="5"»',
    ],
    [
      'metadata that isn’t kept',
      only(meta('s'), '5'),
      '{app="shop"} | keep m',
      '{app="shop"} «| s="5" »| keep m',
    ],
    [
      'dropped before it is there',
      only(json('s'), '5'),
      '{app="shop"} | drop s',
      '{app="shop"} | drop s« | json | s="5"»',
    ],
    [
      'not kept before it is there',
      only(json('s'), '5'),
      '{app="shop"} | keep app',
      '{app="shop"} | keep app« | json | s="5"»',
    ],
    [
      'the label of its name isn’t kept',
      only(json('level'), '5'),
      '{app="shop"} | keep app',
      'refused: taken-away',
    ],
    [
      'the label of its name is dropped',
      only(json('app'), 'zz'),
      '{app="shop"} | json | drop app',
      'refused: taken-away',
    ],
    [
      'the same, by a parser that names it',
      not(json('app'), 'zz'),
      '{app="shop"} | json app="app"',
      'refused: taken-away',
    ],
    [
      'a name that a label has elsewhere',
      only(json('level'), '5'),
      '{app="shop"} | json | drop s',
      '{app="shop"} | json | drop s« | level="5"»',
    ],
    [
      'another parser finds it',
      only({ name: 's', source: 'line', parsers: ['logfmt'] }, '5'),
      '{app="shop"} | json | drop s | logfmt',
      '{app="shop"} | json | drop s | logfmt« | s="5"»',
    ],
    [
      'parser there, after an earlier keep',
      only(inQuery('s'), '5'),
      '{app="shop"} | keep m | json',
      '{app="shop"} | keep m | json« | s="5"»',
    ],
    [
      'the same, and it is dropped',
      only(json('s'), '5'),
      '{app="shop"} | json s="s" | drop s',
      '{app="shop"} «| json | s="5" »| json s="s" | drop s',
    ],
    [
      'named again after that',
      only(inQuery('s'), '5'),
      '{app="shop"} | json | drop s | json s="t"',
      '{app="shop"} | json | drop s | json s="t"« | s="5"»',
    ],
    [
      'dropped, with a parser missing',
      only(both('s'), '5'),
      '{app="shop"} | json | drop s',
      '{app="shop"} | json «| logfmt | s="5" »| drop s',
    ],
    [
      'the same, but others would see the new fields',
      only(both('s'), '5'),
      '{app="shop"} | json | drop s | t="1"',
      'refused: taken-away',
    ],
    [
      'dropped from the line before',
      only(json('s'), '5'),
      '{app="shop"} | json | drop s | line_format "{{.m}}"',
      'refused: taken-away',
    ],
    [
      'left out before a parser finds it',
      not(inQuery('s'), '5'),
      '{app="shop"} | s!="5" | json',
      '{app="shop"} | s!="5" | json« | s!="5"»',
    ],
    [
      'conditions on something else with its name',
      not(json('s'), '5'),
      '{app="shop"} | json | json s="t" | s="5" | drop s',
      '{app="shop"} | json «| s!="5" »| json s="t" | s="5" | drop s',
    ],
    [
      'a condition after it was dropped',
      only(json('s'), '5'),
      '{app="shop"} | json | drop s | s="4"',
      '{app="shop"} | json «| s="5" »| drop s«»',
    ],
    [
      'a condition on what had the name before',
      only(inQuery('s'), '5'),
      '{app="shop"} | json | s="4" | label_format s=t',
      '{app="shop"} | json | s="4" | label_format s=t« | s="5"»',
    ],
    [
      'two names change places',
      only(inQuery('s'), '5'),
      '{app="shop"} | json | label_format s=t,t=s',
      '{app="shop"} | json | label_format s=t,t=s« | s="5"»',
    ],
    [
      'a range of a label that is dropped',
      { do: 'range', field: label('port'), bounds: [{ op: '>', value: 80 }] },
      '{app="shop"} | drop port',
      '{app="shop"} «| port>80 »| drop port',
    ],

    // Asked for twice.
    [
      'not, in two conditions',
      not(meta('s'), 'a'),
      '{app="shop"} | s=~"a|b" | s="a"',
      '{app="shop"} | s«!=»«"a"»«»',
    ],
    [
      'not, of what both allow',
      not(meta('s'), 'b'),
      '{app="shop"} | s=~"a|b" | s=~"b|c|a"',
      '{app="shop"} | s«=»«"a"» | s=~"b|c|a"',
    ],
    [
      'not, allowed by one of two',
      not(meta('s'), 'c'),
      '{app="shop"} | s=~"a|b" | s=~"b|c"',
      '{app="shop"} | s=~"a|b" | s=~"b|c"',
    ],
    [
      'not the text asked for twice',
      noText('a'),
      '{app="shop"} |= "a" |= "a"',
      '{app="shop"} «!=» "a"«»',
    ],
    [
      'a text asked for and left out',
      text('a'),
      '{app="shop"} |= "a" != "a"',
      '{app="shop"} |= "a"«»',
    ],
    [
      'not, before its parser',
      not(both('s'), '5'),
      '{app="shop"} | json | s="5"',
      '{app="shop"} | json«»« | logfmt | s!="5"»',
    ],
    [
      'not a label asked for after the selector',
      not(label('app'), 'a'),
      '{svc="x", app=~"a|b"} | app="a"',
      '{svc="x", app«!=»«"a"»}«»',
    ],
    [
      'a text of the line before',
      text('x'),
      '{app="shop"} |= "x" | json | line_format "{{.m}}"',
      '{app="shop"} |= "x" | json | line_format "{{.m}}"« |= "x"»',
    ],
    [
      'no text of the changed line',
      noText('x'),
      '{app="shop"} |= "x" | decolorize',
      '{app="shop"} |= "x" | decolorize« != "x"»',
    ],

    // What isn't a plain value is never taken for one.
    [
      'not, beside a variable',
      not(meta('s'), 'b'),
      '{app="shop"} | s="$a" or s="b"',
      '{app="shop"} | s="$a" or s="b"« | s!="b"»',
    ],
    [
      'not, a variable in the selector',
      not(label('app'), 'web'),
      '{app="$app"}',
      '{app="$app"«, app!="web"»}',
    ],
    [
      'only, instead of a variable',
      only(meta('s'), 'b'),
      '{app="shop"} | s=~"${a}|b"',
      '{app="shop"} | s«=»«"b"»',
    ],
    [
      'only the text that a number equals',
      only(meta('s'), '200'),
      '{app="shop"} | s==200',
      '{app="shop"} | s«=»«"200"»',
    ],
    [
      'not, beside a number',
      not(meta('s'), '200.0'),
      '{app="shop"} | s=200',
      '{app="shop"} | s=200« | s!="200.0"»',
    ],
    [
      'only, instead of a value or a range',
      only(meta('s'), '5'),
      '{app="shop"} | s="4" or (s>=5 and s<6)',
      '{app="shop"} | «s="5"»',
    ],
    [
      'a text beside a variable',
      text('$x'),
      '{app="shop"} |= "$x"',
      '{app="shop"} |= "$x"« |= "\\x24x"»',
    ],

    // In any case.
    [
      'any case',
      onlyAny(meta('l'), 'error', 'err'),
      '{app="shop"} | l="info"',
      '{app="shop"} | l«=~»«"(?i)error|err"»',
    ],
    [
      'any case, one',
      notAny(meta('l'), 'debug'),
      '{app="shop"}',
      '{app="shop"}« | l!~"(?i)debug"»',
    ],
    [
      'any case, of several',
      notAny(meta('l'), 'error'),
      '{app="shop"} | l=~"info|ERROR|Error"',
      '{app="shop"} | l«=»«"info"»',
    ],
    [
      'any case, as it is',
      onlyAny(meta('l'), 'error', 'err'),
      '{app="shop"} | l=~"(?i)err|error"',
      '{app="shop"} | l=~"(?i)err|error"',
    ],
    [
      'turned to what is asked for in any case',
      notAny(meta('l'), 'ERROR'),
      '{app="shop"} | l=~"(?i)error"',
      '{app="shop"} | l«!~»«"(?i)ERROR"»',
    ],
    [
      'one spelling of any',
      not(meta('l'), 'ERR'),
      '{app="shop"} | l=~"(?i)error|err"',
      '{app="shop"} | l=~"(?i)error|err"« | l!="ERR"»',
    ],
    [
      'a spelling left out already',
      not(meta('l'), 'ERR'),
      '{app="shop"} | l!~"(?i)error|err"',
      '{app="shop"} | l!~"(?i)error|err"',
    ],

    // Ranges.
    [
      'a range or a value',
      {
        do: 'range',
        field: json('s'),
        bounds: [
          { op: '>=', value: 500 },
          { op: '<', value: 600 },
        ],
        or: ['404'],
      },
      '{app="shop"}',
      '{app="shop"}« | json | s="404" or (s>=500 and s<600)»',
    ],
    [
      'the same range or value',
      { do: 'range', field: json('s'), bounds: [{ op: '>=', value: 500 }], or: ['404', '1'] },
      '{app="shop"} | json | s=~"404|1" or s>=500',
      '{app="shop"} | json | s=~"404|1" or s>=500',
    ],
    [
      'two lower ends',
      {
        do: 'range',
        field: meta('s'),
        bounds: [
          { op: '>=', value: 5 },
          { op: '>', value: 4 },
        ],
      },
      '{app="shop"} | s>=1',
      '{app="shop"} | s>=«5»« | s>4»',
    ],
    [
      'a range, asked for before its parser',
      { do: 'range', field: json('s'), bounds: [{ op: '>', value: 7 }] },
      '{app="shop"} | s>5 | json',
      '{app="shop"}«» | json« | s>7»',
    ],
    [
      'a range, instead of one or a value',
      { do: 'range', field: meta('s'), bounds: [{ op: '>', value: 5 }] },
      '{app="shop"} | s="4" or s>=5',
      '{app="shop"}«»« | s>5»',
    ],

    [
      'a range, beside a pattern that stays',
      { do: 'range', field: meta('s'), bounds: [{ op: '>', value: 5 }] },
      '{app="shop"} | s=~"5.."',
      '{app="shop"} | s=~"5.."« | s>5»',
    ],
    [
      'a later condition that goes doesn’t hinder a new parser',
      only(both('s'), '5'),
      '{app="shop"} | json | drop s | s="4"',
      '{app="shop"} | json «| logfmt | s="5" »| drop s«»',
    ],
    [
      'not in any case, with one spelling out',
      notAny(meta('s'), 'ERR'),
      '{app="shop"} | s!="ERR"',
      '{app="shop"} | s!="ERR"« | s!~"(?i)ERR"»',
    ],
    [
      'not, asked for and left out before',
      not(meta('s'), 'a'),
      '{app="shop"} | s!="a" | s="a"',
      '{app="shop"} | s!="a"«»',
    ],

    // Refused.
    ['nothing to select', text('x'), '', 'refused: needs-label'],
    ['nothing to select in {}', text('x'), '{}', 'refused: needs-label'],
    ['only what is not', not(label('app'), 'shop'), '{app="shop"}', 'refused: needs-label'],
    ['the last label', only(label('app')), '{app="shop"}', 'refused: needs-label'],
    ['a query that counts', text('x'), 'sum(rate({app="shop"}[5m]))', 'refused: metric'],
    ['words', text('x'), 'hello', 'refused: by-hand'],
    ['an open selector', text('x'), '{app="shop"', 'refused: unfinished'],
    ['words after the selector', text('x'), '{app="shop"} tim', 'refused: unfinished'],
    ['a name nobody can write', only(meta('a.b'), 'x'), '{app="shop"}', 'refused: name'],
    [
      'a negative number',
      { do: 'range', field: meta('s'), bounds: [{ op: '>=', value: -5 }] },
      '{app="shop"}',
      'refused: number',
    ],
    [
      'no number',
      { do: 'range', field: meta('s'), bounds: [{ op: '>=', value: '5 or x' }] },
      '{app="shop"}',
      'refused: number',
    ],
  ])('%s', (_name, e, before, after) => {
    expect(edit(before, e)).toBe(tidy(after));
  });

  /** Edits the part of `before` between « and ». */
  const at = (before: string, e: (at: { from: number; to: number }) => Edit) => {
    const from = before.indexOf('«');
    const span = { from, to: before.indexOf('»') - 1 };
    return edit(before.replace(/[«»]/g, ''), e(span));
  };
  const remove = (before: string) => at(before, (a) => ({ do: 'remove', at: a }));
  const negate = (before: string) => at(before, (a) => ({ do: 'negate', at: a }));
  const replace = (before: string, ...values: string[]) =>
    at(before, (a) => ({ do: 'replace', at: a, values }));

  it('removes a part with what joined it', () => {
    expect(remove('{«a="1"», b="2"}')).toBe('{«»b="2"}');
    expect(remove('{a="1", «b="2"»}')).toBe('{a="1"«»}');
    expect(remove('{a="1"} «|= "x" or "y"» | json')).toBe('{a="1"}«» | json');
    expect(remove('{a="1"} | «b="2"» and c="3"')).toBe('{a="1"} | «»c="3"');
    expect(remove('{a="1"} | b="2", «c="3"» | d="4"')).toBe('{a="1"} | b="2"«» | d="4"');
    expect(remove('{a="1"} | b="2" and («c="3"»)')).toBe('{a="1"} | b="2"«»');
    expect(
      remove('{a="1"} | (b="2" or c="3") and d="4"'.replace('b="2" or c="3"', '«b="2" or c="3"»')),
    ).toBe('{a="1"} | «»d="4"');
    expect(remove('{a="1"} «| json»')).toBe('{a="1"}«»');
    expect(remove('{a="1"} «| json» | b="1"')).toBe('refused: no-part');
    expect(remove('{a="1"} «| foo»')).toBe('refused: no-part');
    expect(remove('{«a="1"»}')).toBe('refused: needs-label');
    // What is refused already may lose more.
    expect(remove('{«a!="1"»}')).toBe('{«»}');
  });

  it('takes away the parsers that clicks added, if nothing reads them', () => {
    const gone = (before: string) => {
      const from = before.indexOf('«');
      const own = { text: before.replace(/[«»]/g, ''), added: ['json'] as const };
      return lit(editQuery(own, { do: 'remove', at: { from, to: before.indexOf('»') - 1 } }));
    };
    expect(gone('{a="1"} | json | «b="2"»')).toBe('{a="1"}«»');
    expect(gone('{a="1"} | logfmt | json | «b="2"»')).toBe('{a="1"} | logfmt«»');
    expect(gone('{a="1"} | json | «b="2"» | c="3"')).toBe('{a="1"} | json«» | c="3"');
    expect(gone('{a="1"} | json | «b="2"» and c="3"')).toBe('{a="1"} | json | «»c="3"');
    expect(gone('{a="1"} | json b="x" | «b="2"»')).toBe('{a="1"} | json b="x"«»');
  });

  it('keeps count of the parsers it added from edit to edit', () => {
    let q = editQuery('{a="1"}', only(json('s'), '5'));
    const next = (e: Edit) => {
      if (!q.ok) throw new Error(q.reason);
      q = editQuery(q, e);
      return q.ok ? [q.text, q.added] : q.reason;
    };
    expect(next(only(both('p'), 'x'))).toEqual([
      '{a="1"} | json | s="5" | logfmt | p="x"',
      ['json', 'logfmt'],
    ]);
    expect(next(only(json('s')))).toEqual(['{a="1"} | json | logfmt | p="x"', ['json', 'logfmt']]);
    expect(next(only(both('p')))).toEqual(['{a="1"}', []]);
    // One that was there before stays, and so does any in a text that was typed.
    expect(edit('{a="1"} | json | s="5"', only(json('s')))).toBe('{a="1"} | json«»');
    const before = editQuery('{a="1"} | json', only(both('s'), '5'));
    expect(before.ok && before.added).toEqual(['logfmt']);
    expect(before.ok && lit(editQuery(before, only(both('s'))))).toBe('{a="1"} | json«»');
    // Before a stage that only takes fields away it isn't needed either; one that reads them needs it.
    const own = (text: string) =>
      lit(editQuery({ text, added: ['json'] }, only(json('s')), LABELS));
    // The one just before what went, not a person's own further on.
    expect(own('{a="1"} | json | s="5" |= "x" | json')).toBe('{a="1"}«» |= "x" | json');
    expect(own('{a="1"} | json | s="5" | drop s')).toBe('{a="1"}«» | drop s');
    expect(own('{a="1"} | json | s="5" | drop s="1"')).toBe('{a="1"} | json«» | drop s="1"');
    expect(own('{a="1"} | json | s="5" | line_format "{{.m}}"')).toBe(
      '{a="1"} | json«» | line_format "{{.m}}"',
    );
  });

  it('never leaves a text filter where keep or drop would take it', () => {
    expect(negate('{a="1"} | keep b «|= "x"»')).toBe('{a="1"} «!= "x" »| keep b«»');
    expect(remove('{a="1"} | json | drop b «|= "x"» != "y"')).toBe(
      '{a="1"} | json «!= "y" »| drop b«»',
    );
    expect(remove('{a="1"} | drop b | «c="1"» !~ "y" |= "z"')).toBe(
      '{a="1"} «!~ "y" »| drop b«» |= "z"',
    );
    expect(replace('{a="1"} | drop b «|= "x"» != "y"')).toBe('{a="1"} «!= "y" »| drop b«»');
    expect(remove('{a="1"} | drop b="1" «|= "x"» != "y"')).toBe('{a="1"} | drop b="1"«» != "y"');
    expect(remove('{a="1"} | keep b | drop c «|= "x"» != "y"')).toBe(
      '{a="1"} «!= "y" »| keep b | drop c«»',
    );
    // Nor behind a stage that isn't finished, which would take it too.
    expect(negate('{a="1"} | foo «|= "x"»')).toBe('refused: unfinished');
    expect(negate('{a="1"} | foo | drop b «|= "x"»')).toBe('refused: unfinished');
    expect(negate('{a="1"} | label_format b=c «|= "x"»')).toBe(
      '{a="1"} | label_format b=c «!=» "x"',
    );
  });

  it('keeps the line break that ends a comment', () => {
    expect(remove('{a="1"} # why\n| «b="1"» | c="2"')).toBe('{a="1"} # why\n«»| c="2"');
    expect(remove('{a="1"} # why\n| «b="1"»')).toBe('{a="1"} # why\n«»');
    expect(remove('{a="1", # why\n «b="1"», c="2"}')).toBe('{a="1", # why\n «»c="2"}');
  });

  it('puts a name that begins a stage in brackets when it comes first', () => {
    expect(remove('{a="1"} | «b="1"» and json="2" and c="3"')).toBe(
      '{a="1"} | «(»json="2"«)» and c="3"',
    );
    expect(remove('{a="1"} | «b="1"» and (json="2")')).toBe('{a="1"} | «»(json="2")');
  });

  it('turns a part into its opposite', () => {
    expect(negate('{a="1", «b="2"»}')).toBe('{a="1", b«!=»"2"}');
    expect(negate('{a="1"} | «b!~"2.*"»')).toBe('{a="1"} | b«=~»"2.*"');
    // Lines without the field pass neither, so there is no opposite.
    expect(negate('{a="1"} | «b >= 5»')).toBe('refused: no-part');
    expect(negate('{a="1"} | «b = 5»')).toBe('refused: no-part');
    expect(negate('{a="1"} | «b="$x"»')).toBe('refused: no-part');
    expect(negate('{a="1"} «|= "$x"»')).toBe('refused: no-part');
    expect(negate('{a="1"} | «b="1" or b!="2"»')).toBe('refused: no-part');
    expect(negate('{a="1"} | «b=ip("10.0.0.1")»')).toBe('{a="1"} | b«!=»ip("10.0.0.1")');
    expect(negate('{a="1"} | «b=~"(?i)x|y"»')).toBe('{a="1"} | b«!~»"(?i)x|y"');
    expect(negate('{a="1"} | «b="1" or b="2"»')).toBe('{a="1"} | «b!~"1|2"»');
    expect(negate('{a="1"} | «b="1" or c="2"»')).toBe('refused: no-part');
    expect(negate('{a="1"} «|~ "x"»')).toBe('{a="1"} «!~» "x"');
    expect(negate('{a="1"} «!= "x"»')).toBe('{a="1"} «|=» "x"');
    expect(negate('{«a="1"»}')).toBe('refused: needs-label');
  });

  it('gives a part other values', () => {
    expect(replace('{«a!="1"», b="1"}', '2')).toBe('{a!=«"2"», b="1"}');
    expect(replace('{a="1"} | «b="x"»', 'x', 'y')).toBe('{a="1"} | b«=~"x|y"»');
    // What is left keeps all its spellings.
    expect(replace('{a="1"} | «b=~"(?i)x|y"»', 'y')).toBe('{a="1"} | b=~«"(?i)y"»');
    for (const part of [
      '| «b=~"x.*"»',
      '| «b>1.5s»',
      '| «b=ip("10.0.0.1")»',
      '| «b="$x"»',
      '«|= ip("10.0.0.1")»',
      '«|~ "x"»',
      '«|= "$x"»',
    ]) {
      expect([part, replace(`{a="1"} ${part}`, '2')]).toEqual([part, 'refused: no-part']);
    }
    expect(replace('{a="1"} |= "x" «!= "y" or "z"»', 'n', 'm')).toBe(
      '{a="1"} |= "x" != «"n" or "m"»',
    );
    expect(replace('{a="1"} | «b="2"»')).toBe('{a="1"}«»');
  });

  it('does several edits as one, labels first, all or none', () => {
    const r = editQuery('', [text('slow'), not(json('s'), '200'), only(label('app'), 'shop')]);
    expect(r).toMatchObject({
      ok: true,
      text: '{app="shop"} |= "slow" | json | s!="200"',
      added: ['json'],
      splices: [{ from: 0, to: 0 }],
    });
    expect(
      edit('{app="shop"} | json', text('x'), only(meta('l'), 'e'), only(label('app'), 'web')),
    ).toBe('{app=«"web"»}« |= "x"» | json« | l="e"»');
    expect(edit('{app="shop"}', text('x'), only(meta('a b'), 'e'))).toBe('refused: name');
  });
});
