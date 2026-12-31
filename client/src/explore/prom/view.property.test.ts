/** `prop:applied-steps`: what the rows of a query do to it, compared by what the query gives (T09-020 rule 7). */
import { describe, expect, it } from 'vitest';
import { editProm, type PromEdit } from '../../editor/lang/promql/edit';
import type { FnId } from '../../editor/lang/promql/functions';
import { readProm } from '../../editor/lang/promql/read';
import { linesOf, trueFacts, trueJoin, type Line } from '../../test/promMeaning';
import { anyCompared, anyFormula, METRICS, pick } from '../../test/promTexts';
import { mulberry32 } from '../../test/random';
import { isCompared, takenOut, viewOf } from './view';

const ROUNDS = 2500;
const typeOf = (name: string) => trueFacts(METRICS, name).typeOf(name);
const view = (q: string) => viewOf(readProm(q), typeOf);
const edit = (q: string, edits: readonly PromEdit[]) => editProm(q, edits, trueFacts(METRICS, q));
/** Without the rate that the server draws of a bare counter: what a query says, and no more. */
const plainly = (q: string, edits: readonly PromEdit[]) =>
  editProm(q, edits, trueFacts(METRICS, q), { rate: false });
const same = (a: readonly Line[], b: readonly Line[]) => {
  const key = (l: Line) =>
    JSON.stringify(
      Object.entries(l.labels)
        .filter(([, v]) => v !== '')
        .sort(),
    );
  const by = new Map(b.map((l) => [key(l), l.value]));
  return (
    a.length === b.length &&
    a.every((l) => {
      const v = by.get(key(l));
      return (
        v !== undefined &&
        (Object.is(v, l.value) || Math.abs(v - l.value) <= 1e-9 * Math.max(1, Math.abs(v)))
      );
    })
  );
};

describe('prop:applied-steps', () => {
  it('each step is in one row at most, and each row is a step', () => {
    const r = mulberry32(11);
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyFormula(r);
      const on = edit(anyCompared(r), [{ do: 'add', fn: 'change' }]);
      for (const text of on.ok ? [q, on.text] : [q]) {
        const all = view(text).flatMap((row) => [row.step.index, ...row.twins]);
        expect(new Set(all).size, text).toBe(all.length);
      }
    }
  });

  it('what goes from one side of a comparison goes from both, by what the query gives', () => {
    const r = mulberry32(15);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const q = r() < 0.7 ? anyCompared(r) : anyFormula(r);
      const on = edit(q, [{ do: 'add', fn: 'change' }]);
      if (!on.ok) continue;
      const rows = view(on.text).filter((x) => x.twins.length > 0 && x.fn !== 'change');
      if (!isCompared(view(on.text)) || rows.length === 0) continue;
      const row = pick(r, rows);
      const off = edit(on.text, takenOut(readProm(on.text), row));
      if (!off.ok) continue;
      // The same as without the comparison, compared afterwards.
      const alone = view(q).find((x) => x.step.index === row.step.index);
      if (alone === undefined) continue;
      const less = edit(q, takenOut(readProm(q), alone));
      const again = less.ok ? plainly(less.text, [{ do: 'add', fn: 'change' }]) : less;
      if (!again.ok) continue;
      const [a, b] = [linesOf(again.text, METRICS), linesOf(off.text, METRICS)];
      if (a === null || b === null) continue;
      made++;
      expect(same(a, b), `${on.text}\n${off.text}\n${again.text}`).toBe(true);
    }
    expect(made).toBeGreaterThan(300);
  });

  it('what a press puts on, its row takes out again', () => {
    const r = mulberry32(12);
    let made = 0;
    for (let k = 0; k < ROUNDS * 3; k++) {
      const q = anyFormula(r);
      const fn = pick<FnId>(r, [
        'change',
        'offset',
        'at',
        'topk',
        'abs',
        'gt',
        'times',
        'clamp',
        'round',
        'stddev',
      ]);
      // A ratio times 100 is a share.
      const more =
        fn === 'stddev'
          ? { arg: { again: true } }
          : fn === 'times'
            ? { arg: { numbers: ['3'] } }
            : {};
      const on = edit(q, [{ do: 'add', fn, ...more }]);
      if (!on.ok) continue;
      // A shift is put on every side, and goes from every side.
      const mine = view(on.text).filter((x) => x.fn === fn);
      const rows = fn === 'offset' || fn === 'at' ? mine : mine.slice(-1);
      expect(rows.length, `${q}\n${on.text}`).toBeGreaterThan(0);
      const reading = readProm(on.text);
      const drops = rows.toReversed().flatMap((row) => takenOut(reading, row));
      const off = edit(on.text, drops);
      expect(off.ok, `${q}\n${on.text}`).toBe(true);
      if (!off.ok) continue;
      const [a, b] = [linesOf(q, METRICS), linesOf(off.text, METRICS)];
      if (a === null || b === null) continue;
      made++;
      expect(off.text === q || same(a, b), `${q}\n${on.text}\n${off.text}`).toBe(true);
    }
    expect(made).toBeGreaterThan(ROUNDS / 2);
  });

  it('what is compared with itself stays so, whatever is changed in a row', () => {
    const r = mulberry32(13);
    let made = 0;
    for (let k = 0; k < ROUNDS * 3; k++) {
      const q = r() < 0.4 ? anyCompared(r) : anyFormula(r);
      const on = edit(q, [{ do: 'add', fn: 'change' }]);
      if (!on.ok) continue;
      const rows = view(on.text);
      if (!isCompared(rows)) continue;
      const ranges = rows.filter((x) => x.step.node.kind === 'range' && x.twins.length > 0);
      if (ranges.length === 0) continue;
      const row = pick(r, ranges);
      const window = pick(r, ['7m', '20m']);
      const steps = [...row.twins, row.step.index].toSorted((a, b) => b - a);
      const set = edit(
        on.text,
        steps.map((step) => ({ do: 'set', step, arg: { window } })),
      );
      if (!set.ok) continue;
      made++;
      expect(
        view(set.text).map((x) => x.fn),
        `${on.text}\n${set.text}`,
      ).toEqual(rows.map((x) => x.fn));
    }
    expect(made).toBeGreaterThan(200);
  });

  it('a label of another metric leaves the values as they are, whatever that metric is', () => {
    const r = mulberry32(16);
    let made = 0;
    for (let k = 0; k < ROUNDS / 5; k++) {
      const filter = pick(r, ['', '{x="a"}', '{p="1",y!="u"}', '{x=~"a|b"}']);
      const metric = pick(r, ['a_total', 'one_total', 'g', 'k']);
      const q = metric.endsWith('_total') ? `rate(${metric}${filter}[5m])` : metric + filter;
      const [left] = readProm(q).selectors;
      if (left === undefined) continue;
      const lender = pick(r, ['b_info', 's']);
      const join = trueJoin(METRICS, left, lender);
      const on = edit(q, [{ do: 'add', fn: 'label_from', arg: { labels: ['n'] }, join }]);
      expect(on.ok, `${q} ${lender}`).toBe(true);
      if (!on.ok) continue;
      const [a, b] = [linesOf(q, METRICS), linesOf(on.text, METRICS)];
      if (a === null || b === null) throw new Error(on.text);
      const without = b.map(({ labels: { n, ...labels }, value }) => {
        expect(n).toBe('n1');
        return { labels, value };
      });
      made++;
      expect(same(a, without), on.text).toBe(true);
      const row = view(on.text).find((x) => x.fn === 'label_from');
      expect(row, on.text).toBeDefined();
      if (row === undefined) continue;
      expect(edit(on.text, takenOut(readProm(on.text), row))).toMatchObject({ text: q });
    }
    expect(made).toBeGreaterThan(100);
  });

  it('two metrics give as many lines as were said to have a partner', () => {
    const r = mulberry32(14);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const filter = pick(r, ['', '{x="a"}', '{p="1",y!="u"}', '{x=~"a|b"}']);
      const metric = pick(r, ['a_total', 'one_total', 'g', 'k']);
      const q = metric.endsWith('_total') ? `rate(${metric}${filter}[5m])` : metric + filter;
      const [left] = readProm(q).selectors;
      if (left === undefined) continue;
      const fn = pick<FnId>(r, ['divide_by', 'minus_metric', 'times_metric', 'and', 'label_from']);
      const other =
        fn === 'label_from' ? 'b_info' : pick(r, ['b_total', 'one_total', 'k', 'g', 'b_info']);
      if (other === metric) continue;
      const join = trueJoin(METRICS, left, other);
      const arg = fn === 'label_from' ? { labels: ['n'] } : { metric: other };
      const on = edit(q, [{ do: 'add', fn, arg, join }]);
      if (!on.ok) continue;
      const lines = linesOf(on.text, METRICS);
      made++;
      // Nobody is told of pairs that the database would refuse.
      expect(lines, on.text).not.toBeNull();
      expect(lines?.length, on.text).toBe(join.paired);
      const lost = on.said.find((s) => s.key === 'leftOut')?.count ?? 0;
      expect(lost, on.text).toBe(join.left - join.paired);
    }
    expect(made).toBeGreaterThan(ROUNDS / 4);
  });
});
