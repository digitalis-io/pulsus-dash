import { describe, expect, it } from 'vitest';
import { editQuery, type Edit, type EditResult, type FieldRef } from './edit';

const label = (name: string): FieldRef => ({ name, source: 'label', parsers: [] });
const meta = (name: string): FieldRef => ({ name, source: 'metadata', parsers: [] });
const inQuery = (name: string): FieldRef => ({ name, source: 'query', parsers: [] });
const json = (name: string): FieldRef => ({ name, source: 'line', parsers: ['json'] });
const both = (name: string): FieldRef => ({ name, source: 'line', parsers: ['json', 'logfmt'] });

const only = (field: FieldRef, ...values: string[]): Edit => ({ do: 'only', field, values });
const not = (field: FieldRef, ...values: string[]): Edit => ({ do: 'not', field, values });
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
const edit = (before: string, ...edits: Edit[]) => lit(editQuery(before, edits));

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
      'the parser names it',
      only(json('s'), '5'),
      '{app="shop"} | json s="a.s"',
      '{app="shop"} | json s="a.s"« | s="5"»',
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
      'only a number as it is',
      only(meta('s'), '200'),
      '{app="shop"} | s=200',
      '{app="shop"} | s=200',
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
      { do: 'range', field: json('s'), min: { value: 500 }, max: { value: 600, open: true } },
      '{app="shop"}',
      '{app="shop"}« | json | s>=500 and s<600»',
    ],
    [
      'another range',
      { do: 'range', field: meta('s'), min: { value: 400 }, max: { value: 599 } },
      '{app="shop"} | s>=500 and s<600',
      '{app="shop"} | s>=«400» and s«<=»«599»',
    ],
    [
      'one end less',
      { do: 'range', field: meta('s'), min: { value: 500 } },
      '{app="shop"} | s>=500 and s<600',
      '{app="shop"} | s>=500«»',
    ],
    [
      'instead of a value',
      { do: 'range', field: meta('d'), min: { value: '1.5s', open: true } },
      '{app="shop"} | d="1s" | d!="2s"',
      '{app="shop"}«» | d!="2s"« | d>1.5s»',
    ],
    [
      'of a label',
      { do: 'range', field: label('port'), min: { value: 80 } },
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
      { do: 'range', field: meta('s'), min: { value: -5 } },
      '{app="shop"}',
      'refused: number',
    ],
    [
      'no number',
      { do: 'range', field: meta('s'), min: { value: '5 or x' } },
      '{app="shop"}',
      'refused: number',
    ],
  ])('%s', (_name, e, before, after) => {
    // Two changes side by side are one stretch.
    expect(edit(before, e)).toBe(after.replaceAll('««', '«').replaceAll('»«', ''));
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

  it('takes away the parsers it is told to, if nothing reads them', () => {
    const gone = (before: string) =>
      at(before, (a) => ({ do: 'remove', at: a, parsers: ['json'] }));
    expect(gone('{a="1"} | json | «b="2"»')).toBe('{a="1"}«»');
    expect(gone('{a="1"} | logfmt | json | «b="2"»')).toBe('{a="1"} | logfmt«»');
    expect(gone('{a="1"} | json | «b="2"» | c="3"')).toBe('{a="1"} | json«» | c="3"');
    expect(gone('{a="1"} | json | «b="2"» and c="3"')).toBe('{a="1"} | json | «»c="3"');
    expect(gone('{a="1"} | json b="x" | «b="2"»')).toBe('{a="1"} | json b="x"«»');
  });

  it('turns a part into its opposite', () => {
    expect(negate('{a="1", «b="2"»}')).toBe('{a="1", b«!=»"2"}');
    expect(negate('{a="1"} | «b!~"2.*"»')).toBe('{a="1"} | b«=~»"2.*"');
    expect(negate('{a="1"} | «b >= 5»')).toBe('{a="1"} | b «<» 5');
    expect(negate('{a="1"} | «b="1" or b="2"»')).toBe('{a="1"} | «b!~"1|2"»');
    expect(negate('{a="1"} | «b="1" or c="2"»')).toBe('refused: no-part');
    expect(negate('{a="1"} «|~ "x"»')).toBe('{a="1"} «!~» "x"');
    expect(negate('{a="1"} «!= "x"»')).toBe('{a="1"} «|=» "x"');
    expect(negate('{«a="1"»}')).toBe('refused: needs-label');
  });

  it('gives a part other values', () => {
    expect(replace('{«a!="1"», b="1"}', '2')).toBe('{a!=«"2"», b="1"}');
    expect(replace('{a="1"} | «b=~"x.*"»', 'x', 'y')).toBe('{a="1"} | b=~«"x|y"»');
    expect(replace('{a="1"} |= "x" «!~ "y" or "z"»', 'n', 'm')).toBe(
      '{a="1"} |= "x" «!=» «"n" or "m"»',
    );
    expect(replace('{a="1"} | «b="2"»')).toBe('{a="1"}«»');
  });

  it('does several edits as one, labels first, all or none', () => {
    const r = editQuery('', [text('slow'), not(json('s'), '200'), only(label('app'), 'shop')]);
    expect(r).toMatchObject({
      ok: true,
      text: '{app="shop"} |= "slow" | json | s!="200"',
      parsers: ['json'],
      splices: [{ from: 0, to: 0 }],
    });
    expect(
      edit('{app="shop"} | json', text('x'), only(meta('l'), 'e'), only(label('app'), 'web')),
    ).toBe('{app=«"web"»}« |= "x"» | json« | l="e"»');
    expect(edit('{app="shop"}', text('x'), only(meta('a b'), 'e'))).toBe('refused: name');
  });
});
