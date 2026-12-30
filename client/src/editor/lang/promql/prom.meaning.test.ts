/** `prop:prom-edit`: what a query gives stays what it was, beside what was pressed (T09-020 rule 7). */
import { describe, expect, it } from 'vitest';
import { linesOf, matched, NOW, TOGETHER, trueFacts, type Line } from '../../../test/promMeaning';
import { anyFormula, anyPress, anyUnit, METRICS, pick } from '../../../test/promTexts';
import { mulberry32 } from '../../../test/random';
import { editProm, type PromEdit } from './edit';
import { readProm, type Selector } from './read';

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

/** Whether two selectors with other filters have the same series, as with all values ticked and with none. */
function hasSameSeries(text: string): boolean {
  const { selectors } = readProm(text);
  const filters = (s: (typeof selectors)[number]) =>
    s.braces === null ? '' : text.slice(s.braces.from, s.braces.to);
  return selectors.some((a) =>
    selectors.some(
      (b) =>
        a.metric === b.metric &&
        filters(a) !== filters(b) &&
        matched(METRICS, a).length > 0 &&
        keysOf(a) === keysOf(b),
    ),
  );
}
const keysOf = (s: Selector) => JSON.stringify(matched(METRICS, s).map((x) => x.labels));

/** Whether a value is ticked somewhere in a query. */
const holds = (text: string, label: string, value: string) =>
  readProm(text).selectors.some((s) =>
    s.matchers.some(
      (m) => m.label === label && m.op.startsWith('=') && m.values?.includes(value) === true,
    ),
  );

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
    for (const { edit, e, after, what } of formulas(4)) {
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
      // A pattern on the pressed side itself stays, and may let through none of the values (T09 §4.9).
      if (edit.do === 'value' && edit.at !== undefined && what.includes('.*')) continue;
      made++;
      expect(isDead(after), what).toBe(false);
      // The highest of all may well be the highest of some, and two filters may let the same through, or only one line
      // that a share is worked out for.
      const mayBeFlat = /max(?: by|\()|group_left \(\)/.test(what) || hasSameSeries(e.text);
      if (!mayBeFlat && !(edit.do === 'add' && edit.fn === 'at'))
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
    for (const { q, edit, e, before, after, what } of formulas(6)) {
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
      // Ticked anew: its lines must come through, also past the filters of a side that wasn’t written.
      if (!q.includes('topk') && (on || (!edit.not && !holds(q, label, value))))
        expect(shown, what).toContain(value);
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

  it('refuses no value whose lines the query shows, and no Not that leaves some', () => {
    const r = mulberry32(12);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyFormula(r);
      const label = pick(r, ['p', 'x', 'y']);
      const value = { p: '1', x: 'b', y: 'v' }[label] ?? '';
      const edit: PromEdit = { do: 'value', label, value, not: r() < 0.5 };
      if (/topk/.test(q) || holds(q, label, value)) continue;
      const isLeft = (linesOf(q, METRICS) ?? []).some(
        ({ labels: { [label]: v } }) => v !== undefined && (v === value) !== edit.not,
      );
      if (!isLeft) continue;
      made++;
      const e = editProm(q, [edit], trueFacts(METRICS, q));
      if (!e.ok)
        expect(e.reason, `${q}\n${JSON.stringify(edit)}`).not.toMatch(/^(?:wouldEmpty|noLabel)$/);
    }
    expect(made).toBeGreaterThan(200);
  });

  it('says that a value is on one side only when another side has series without it', () => {
    const r = mulberry32(9);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyFormula(r);
      const label = pick(r, ['p', 'x', 'y']);
      const value = { p: '1', x: 'b', y: 'v' }[label] ?? '';
      const edit: PromEdit = { do: 'value', label, value, not: r() < 0.3 };
      const e = editProm(q, [edit], trueFacts(METRICS, q));
      if (!e.ok || holds(q, label, value)) continue;
      const { selectors } = readProm(e.text);
      const isEverywhere = selectors.every((s) =>
        s.matchers.some((m) => m.label === label && m.values?.includes(value) === true),
      );
      if (selectors.length > 1 && !isEverywhere) continue;
      made++;
      const what = `${q}\n${JSON.stringify(edit)}\n${e.text}`;
      expect(
        e.said.filter((s) => s.key !== 'valuesWent'),
        what,
      ).toEqual([]);
    }
    expect(made).toBeGreaterThan(200);
  });

  it('refuses for want of a label only where a series has none', () => {
    const r = mulberry32(10);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyFormula(r);
      if (/ on |label_replace/.test(q)) continue;
      const label = pick(r, ['p', 'x', 'y', 'n']);
      const edit = pick<PromEdit>(r, [
        { do: 'group', label, on: true },
        { do: 'value', label, value: '1', not: false },
      ]);
      const facts = trueFacts(METRICS, q);
      const e = editProm(q, [edit], facts);
      if (e.ok || e.reason !== 'noLabel') continue;
      made++;
      const lacks = readProm(q).selectors.some(
        (s) => facts.labelsOf(s.metric ?? '')?.includes(label) !== true,
      );
      expect(lacks, `${q}\n${JSON.stringify(edit)}`).toBe(true);
    }
    expect(made).toBeGreaterThan(50);
  });

  it('gives the same for a rate each minute as for one each second, once the rate is gone', () => {
    const r = mulberry32(11);
    let made = 0;
    for (let k = 0; k < ROUNDS; k++) {
      const [timed, plain] = anyUnit(r);
      const steps = readProm(timed).steps;
      const rate = steps.findIndex((s) => s.node.kind === 'range');
      const edit = pick<PromEdit>(r, [
        { do: 'add', fn: 'increase' },
        { do: 'add', fn: 'resets' },
        { do: 'add', fn: 'histogram_quantile' },
        { do: 'add', fn: 'histogram_average' },
        { do: 'metric', name: 'g' },
        { do: 'metric', name: 'h' },
        { do: 'drop', step: rate },
        { do: 'set', step: rate, arg: { unit: 'second' } },
      ]);
      // The plain text is in seconds already.
      if (edit.do === 'set') {
        const e = editProm(timed, [edit], trueFacts(METRICS, timed));
        expect(e.ok ? e.text : e.reason, timed).toBe(plain);
        made++;
        continue;
      }
      const [a, b] = [timed, plain].map((q) => editProm(q, [edit], trueFacts(METRICS, q)));
      // A histogram stays one, and its rate too.
      if (edit.do === 'metric' && edit.name === 'h' && timed.includes('h_bucket')) continue;
      if (a?.ok !== true || b?.ok !== true) {
        expect(a?.ok, `${timed}\n${JSON.stringify(edit)}`).toBe(b?.ok);
        continue;
      }
      made++;
      expect(a.text, `${timed}\n${JSON.stringify(edit)}`).toBe(b.text);
    }
    expect(made).toBeGreaterThan(ROUNDS / 3);
  });
});
