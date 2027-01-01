// unit:chosen-rows: what is chosen in a PromQL text, each condition once; what × and "is not" change (T09-026).
import { describe, expect, it } from 'vitest';
import { editProm, type PromEdit } from '../../editor/lang/promql/edit';
import { readProm } from '../../editor/lang/promql/read';
import { madeFacts } from '../../test/promFacts';
import { SHAPES } from '../../test/promShapes';
import { chosenSays } from '../../pages/explore/browse/chosen';
import { conditionRows } from './chosenRows';

const rowsOf = (q: string, at: number | null = null) => {
  const r = readProm(q);
  const one = at === null ? undefined : r.selectors[at];
  return conditionRows(one === undefined ? r.selectors : [one], at);
};
const says = (q: string) => rowsOf(q).map(chosenSays);
const press = (q: string, edits: readonly PromEdit[], metrics = {}) => {
  const r = editProm(q, edits, madeFacts(metrics, q));
  return r.ok ? r.text : `! ${r.reason}`;
};

describe('unit:chosen-rows', () => {
  it.each([
    ['m{a="x"}', ['a is x']],
    ['m{a=~"x|y"}', ['a is x or y']],
    ['m{a!="x",a!="y"}', ['a is not x', 'a is not y']],
    ['m{a=~"x.*",b!~".*y.*",c=~"z+"}', ['a starts with x', 'b doesn’t contain y', 'c matches z+']],
    ['m{a!="",b="",c=~"x|"}', ['a is there', 'b is missing', 'c is x or missing']],
    ['m{a=~"$v",b="$v"}', ['a matches $v', 'b is $v']],
    ['m{a="x"} / n{a="x"}', ['a is x']],
    ['m{a=~"x|y"} / n{a=~"y|x"}', ['a is x or y']],
    ['m{a="x"} / n{a="y"}', ['a is x', 'a is y']],
    ['m', []],
  ])('%s', (q, want) => {
    expect(says(q)).toEqual(want);
  });

  it('60 queries of boards: each condition once, and only it changes', () => {
    let n = 0;
    for (const q of SHAPES) {
      const r = readProm(q);
      const all = r.selectors.flatMap((s) => s.matchers.filter((m) => m.label !== '__name__'));
      const rows = rowsOf(q);
      const kind = (m: (typeof all)[number]) =>
        JSON.stringify([m.label, m.op.startsWith('!'), m.op.endsWith('~'), m.value]);
      expect(rows, q).toHaveLength(new Set(all.map(kind)).size);
      for (const row of rows) {
        n++;
        const turned = press(q, row.turn);
        if (turned.startsWith('! ')) expect(['! hand', '! sameSides']).toContain(turned);
        else {
          // Nothing but signs of comparison; twice round is the same text.
          const signs = (t: string) => t.replace(/(!=|=~|!~|=)/g, '?');
          expect(signs(turned)).toBe(signs(q));
          expect(rowsOf(turned).map((x) => x.values)).toContainEqual(row.values);
        }
        const gone = press(q, row.out);
        if (gone.startsWith('! ')) expect(['! hand', '! sameSides']).toContain(gone);
        else expect(rowsOf(gone).some((x) => x.key === row.key)).toBe(false);
      }
    }
    expect(n).toBeGreaterThan(40);
  });

  it.each([
    ['m{a=~"x|y",b="z"}', 'm{a!~"x|y",b="z"}'],
    ["m{a = 'x', b='z'}", "m{a != 'x', b='z'}"],
    ['m{a!=""}', 'm{a=""}'],
    ['m{a=~"$v.*"}', 'm{a!~"$v.*"}'],
    ['m{a="x"} / n{a="x"}', 'm{a!="x"} / n{a!="x"}'],
  ])('turns %s', (q, want) => {
    expect(press(q, rowsOf(q)[0]?.turn ?? [])).toBe(want);
  });

  it('one side of two', () => {
    const q = 'm{a="x"} / n{a="x"}';
    expect(press(q, rowsOf(q, 1)[0]?.turn ?? [])).toBe('m{a="x"} / n{a!="x"}');
  });

  it('a turn that leaves one side of two without series is refused', () => {
    const q = 'm{a!="x"} / n{a!="x"}';
    const gauge = (a: string[]) => ({ type: 'gauge' as const, series: 2, labels: { a } });
    const metrics = { m: gauge(['x', 'y']), n: gauge(['y', 'z']) };
    expect(press(q, rowsOf(q)[0]?.turn ?? [], metrics)).toBe('! wouldEmpty');
  });
});
