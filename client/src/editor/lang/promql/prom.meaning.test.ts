/** `prop:prom-edit`: what a query gives stays what it was, beside what was pressed (T09-020 rule 7). */
import { describe, expect, it } from 'vitest';
import { linesOf, NOW, TOGETHER, trueFacts, type Line } from '../../../test/promMeaning';
import { anyFormula, anyPress, METRICS, pick } from '../../../test/promTexts';
import { mulberry32 } from '../../../test/random';
import { editProm } from './edit';
import { readProm } from './read';

const ROUNDS = 3000;

/** How the results of a query look: at three times, so that what never changes shows. */
function resultsOf(text: string): readonly Line[][] | null {
  const all = [NOW, NOW - 1300, NOW - 2700].map((t) => linesOf(text, METRICS, t));
  return all.some((x) => x === null) ? null : all.map((x) => [...(x ?? [])]);
}
const same = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
/** All lines have the same number at all times. */
const isFlat = (all: readonly (readonly Line[])[], least = 4) => {
  const v = all.flatMap((x) => x.map((l) => l.value));
  return v.length >= least && v.every((x) => same(x, v[0] ?? NaN));
};
const isDead = (all: readonly (readonly Line[])[]) =>
  all.every((x) => x.every((l) => Number.isNaN(l.value)));

describe('prop:prom-edit meaning', () => {
  /** Edits of formulas that were made, with what each query gives before and after. */
  function* formulas(seed: number) {
    const r = mulberry32(seed);
    for (let k = 0; k < ROUNDS * 2; k++) {
      const q = anyFormula(r);
      const { selectors, steps } = readProm(q);
      const edit = anyPress(r, selectors.length, steps.length);
      const e = editProm(q, [edit], trueFacts(METRICS, q));
      if (!e.ok) continue;
      const before = resultsOf(q);
      const after = resultsOf(e.text);
      // What says nothing as it stands can't lose its meaning.
      if (before === null || isDead(before) || isFlat(before, 1)) continue;
      yield { q, edit, e, before, after, what: `${q}\n${JSON.stringify(edit)}\n${e.text}` };
    }
  }

  it('leaves no query empty, without numbers, or always the same, that wasn’t so', () => {
    let made = 0;
    for (const { edit, before, after, what } of formulas(4)) {
      // The database says itself that pairs aren't unique.
      if (after === null) continue;
      // These may give nothing, or one number, by what they are.
      if (
        edit.do === 'add' &&
        !/^(?:offset|at|change|increase|irate|share_of|divide_by|minus_metric|histogram_\w+)$/.test(
          edit.fn,
        )
      )
        continue;
      made++;
      expect(isDead(after), what).toBe(false);
      // The highest of all may well be the highest of some.
      if (!/max(?: by|\()/.test(what) && !(edit.do === 'add' && edit.fn === 'at'))
        expect(isFlat(after), what).toBe(false);
    }
    expect(made).toBeGreaterThan(ROUNDS / 4);
  });

  it('puts lines together that the query has, not what is inside it', () => {
    let made = 0;
    for (const { q, edit, before, after, what } of formulas(5)) {
      if (edit.do !== 'add' || after === null) continue;
      const f = TOGETHER[edit.fn];
      // An aggregation that is there changes its word instead.
      if (
        f === undefined ||
        /(?:sum|avg|max)(?: by|\()/.test(q.replace(/scalar\(.*\)|group_left.*/, ''))
      )
        continue;
      made++;
      before.forEach((lines, k) => {
        expect(after[k]?.length, what).toBe(1);
        expect(same(after[k]?.[0]?.value ?? NaN, f(lines.map((l) => l.value))), what).toBe(true);
      });
    }
    expect(made).toBeGreaterThan(50);
  });

  it('shows no value that was turned off, and only those that were ticked', () => {
    let made = 0;
    for (const { edit, e, before, after, what } of formulas(6)) {
      if (edit.do !== 'value' || after === null || e.said.length > 0) continue;
      // On one side of two the other may still show it.
      if (edit.at !== undefined) continue;
      const { label, value } = edit;
      const has = (all: readonly Line[][]) =>
        all.every((x) => x.every((l) => l.labels[label] !== undefined));
      if (!has(before) || !has(after)) continue;
      const reading = readProm(e.text).selectors.flatMap((s) =>
        s.matchers.filter((m) => m.label === label),
      );
      if (reading.length === 0) continue;
      made++;
      const on = reading.every((m) => m.op.startsWith('=') && m.values?.includes(value));
      const gone = reading.some((m) => m.op.startsWith('!') && m.values?.includes(value));
      const shown = after.flatMap((x) => x.map((l) => l.labels[label]));
      if (on) expect(shown, what).toContain(value);
      if (gone) expect(shown, what).not.toContain(value);
    }
    expect(made).toBeGreaterThan(20);
  });

  it('keeps the filters, shifts and steps round a histogram that it reads another way', () => {
    const r = mulberry32(7);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyFormula(r);
      if (!q.includes('h_')) continue;
      const fn = pick(r, [
        'histogram_quantile',
        'histogram_average',
        'histogram_share',
        'histogram_rate',
      ] as const);
      const e = editProm(q, [{ do: 'add', fn }], trueFacts(METRICS, q));
      if (!e.ok) continue;
      made++;
      const what = `${q}\n${fn}\n${e.text}`;
      const kept = (t: string) => {
        const { selectors } = readProm(t);
        return new Set(
          selectors.map((s) =>
            [...s.matchers.filter((m) => m.label !== 'le'), s.offset, s.at, s.window]
              .map((x) => (x === null ? '' : t.slice(x.from, x.to)))
              .join(' '),
          ),
        );
      };
      expect(kept(e.text), what).toEqual(kept(q));
      const words = (t: string) => readProm(t).steps.map((s) => s.fn);
      for (const step of ['avg', 'abs', 'topk', '*'])
        expect(words(e.text).includes(step), what).toBe(words(q).includes(step));
    }
    expect(made).toBeGreaterThan(100);
  });

  it('gives each line the label it is grouped by', () => {
    let made = 0;
    for (const { edit, after, what } of formulas(8)) {
      if (edit.do !== 'group' || !edit.on || after === null) continue;
      made++;
      for (const l of after.flat()) expect(l.labels[edit.label], what).toBeDefined();
    }
    expect(made).toBeGreaterThan(50);
  });
});
