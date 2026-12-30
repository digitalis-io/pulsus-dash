/** `prop:prom-read` and `prop:prom-edit` (T09-020). */
import { describe, expect, it } from 'vitest';
import { madeFacts } from '../../../test/promFacts';
import {
  anyEdit,
  anyFormula,
  anyPress,
  anyQuery,
  anyText,
  METRICS,
  pick,
} from '../../../test/promTexts';
import { linesOf, NOW, TOGETHER, trueFacts, type Line } from '../../../test/promMeaning';
import { mulberry32 } from '../../../test/random';
import type { Span } from '../change';
import { editProm, type PromEdit, type PromEdited } from './edit';
import { childrenOf, readProm, type PromNode, type PromReading } from './read';

const ROUNDS = 3000;

/** Every piece lies in the one round it, in order, and nothing stands outside the outermost but spaces and comments. */
function expectWhole(r: PromReading): void {
  const { text, root } = r;
  if (root === null) return;
  const inside = (a: Span | null, b: Span) => {
    if (a === null) return;
    expect(a.from).toBeGreaterThanOrEqual(b.from);
    expect(a.to).toBeLessThanOrEqual(b.to);
    expect(a.to).toBeGreaterThanOrEqual(a.from);
  };
  const walk = (n: PromNode) => {
    inside(n, n.outer);
    if (n.kind === 'selector') {
      for (const s of [n.core, n.nameAt, n.braces, n.window, n.offset, n.at, ...n.matchers])
        inside(s, n);
      expect(text.slice(n.core.from, n.core.to)).toMatch(/^[\w:{$]/);
      if (n.window !== null) expect(text[n.window.from]).toBe('[');
      if (n.offset !== null) expect(text.slice(n.offset.from).toLowerCase()).toMatch(/^offset/);
      if (n.at !== null) expect(text[n.at.from]).toBe('@');
      expect(r.selectors[n.index]).toBe(n);
    }
    let at = n.from;
    for (const c of childrenOf(n)) {
      expect(c.outer.from).toBeGreaterThanOrEqual(at);
      inside(c.outer, n);
      at = c.outer.to;
      walk(c);
    }
  };
  walk(root);
  const around = [...r.comments]
    .reverse()
    .filter((c) => c.to <= root.outer.from || c.from >= root.outer.to)
    .reduce((t, c) => t.slice(0, c.from) + ' '.repeat(c.to - c.from) + t.slice(c.to), text);
  expect((around.slice(0, root.outer.from) + around.slice(root.outer.to)).trim()).toBe('');
}

function applied(before: string, e: Extract<PromEdited, { ok: true }>): string {
  let text = '';
  let at = 0;
  for (const s of e.splices) {
    expect(s.from).toBeGreaterThanOrEqual(at);
    text += before.slice(at, s.from) + s.insert;
    at = s.to;
  }
  return text + before.slice(at);
}

const commentsOf = (text: string) => {
  const r = readProm(text);
  return r.comments.map((c) => text.slice(c.from, c.to)).sort();
};
const go = (text: string, edits: readonly PromEdit[], auto = {}) =>
  editProm(text, edits, madeFacts(METRICS, text), auto);
const filtersOf = (text: string, label: string) =>
  readProm(text).selectors.map((s) =>
    s.matchers.filter((m) => m.label !== label).map((m) => text.slice(m.from, m.to)),
  );

describe('prop:prom-read', () => {
  it('reads any query whole, and any text without throwing', () => {
    const r = mulberry32(1);
    for (let k = 0; k < ROUNDS; k++) {
      const q = anyQuery(r);
      const reading = readProm(q);
      expect(reading.error, q).toBeNull();
      expectWhole(reading);
      const t = anyText(r);
      const other = readProm(t);
      expect(other.text).toBe(t);
      if (other.error !== null) expect(other.root).toBeNull();
      expectWhole(other);
      if (other.closing !== null) expect(readProm(t + other.closing).error).toBeNull();
    }
  });
});

describe('prop:prom-edit', () => {
  it('changes only what it says, and leaves a text that reads', () => {
    const r = mulberry32(2);
    let made = 0;
    for (let k = 0; k < ROUNDS * 2; k++) {
      const q = anyQuery(r);
      const { selectors, steps } = readProm(q);
      const edit = anyEdit(r, selectors.length, steps.length);
      const e = go(q, [edit]);
      if (!e.ok) continue;
      made++;
      const what = `${q}\n${JSON.stringify(edit)}\n${e.text}`;
      expect(applied(q, e), what).toBe(e.text);
      expect(readProm(e.text).error, what).toBeNull();
      if (e.text !== '')
        for (const c of commentsOf(q)) expect(commentsOf(e.text), what).toContain(c);
      for (const a of e.auto) expect(e.text.slice(a.from, a.to), what).toBe(a.fn);
      if (edit.do === 'value' || edit.do === 'pattern' || edit.do === 'clearLabel') {
        // The other filters, and all steps, stay to the letter.
        expect(filtersOf(e.text, edit.label), what).toEqual(filtersOf(q, edit.label));
        const names = (t: string) => readProm(t).steps.map((s) => s.fn);
        expect(names(e.text), what).toEqual(names(q));
      }
      if (edit.do === 'group' || edit.do === 'move')
        expect(filtersOf(e.text, ''), what).toEqual(filtersOf(q, ''));
    }
    expect(made).toBeGreaterThan(ROUNDS / 2);
  });

  it('gives the text back when a press is taken back', () => {
    const r = mulberry32(3);
    let made = 0;
    for (let k = 0; k < ROUNDS * 2; k++) {
      const q = anyQuery(r, true);
      const label = pick(r, ['p', 'x', 'y']);
      const reading = readProm(q);
      const value = { p: '1', x: 'a', y: 'u' }[label] ?? '';
      const stands = q.includes(`${label}=`) || q.includes(`${label}!`);
      const edit = pick<() => [PromEdit, PromEdit] | null>(r, [
        () =>
          stands
            ? null
            : [
                { do: 'value', label, value, not: false },
                { do: 'value', label, value, not: false },
              ],
        () =>
          stands
            ? null
            : [
                { do: 'value', label, value, not: true },
                { do: 'value', label, value, not: true },
              ],
        () =>
          reading.steps.some(
            (s) => s.node.kind === 'aggregate' && s.node.grouping?.names.includes(label),
          )
            ? null
            : [
                { do: 'group', label, on: true },
                { do: 'group', label, on: false },
              ],
        () => [
          { do: 'add', fn: pick(r, ['times', 'abs', 'gt', 'clamp'] as const) },
          { do: 'drop', step: reading.steps.length },
        ],
      ])();
      if (edit === null) continue;
      const there = go(q, [edit[0]]);
      // What was said to go or come isn't taken back by the same press.
      if (!there.ok || there.said.length > 0) continue;
      // A rate that was written for the step stays.
      if (there.auto.some((a) => a.why === 'kind')) continue;
      const back = go(there.text, [edit[1]], { auto: there.auto });
      const what = `${q}\n${JSON.stringify(edit)}\n${there.text}`;
      if (edit[0].do === 'group' && /group_left|on \(|without/.test(q)) continue;
      expect(back.ok ? back.text : back.reason, what).toBe(q);
      made++;
    }
    expect(made).toBeGreaterThan(ROUNDS / 4);
  });

  it('gives one text for values, groups and functions in any order', () => {
    const presses: readonly PromEdit[] = [
      { do: 'value', label: 'x', value: 'a', not: false },
      { do: 'metric', name: 'a_total' },
      { do: 'group', label: 'y', on: true },
      { do: 'add', fn: 'topk' },
    ];
    const orders = (left: readonly PromEdit[]): PromEdit[][] =>
      left.length === 0
        ? [[]]
        : left.flatMap((p) => orders(left.filter((o) => o !== p)).map((o) => [p, ...o]));
    const texts = new Set<string>();
    for (const order of orders(presses)) {
      let text = '';
      let auto: Extract<PromEdited, { ok: true }>['auto'] = [];
      for (const e of order) {
        const done = go(text, [e], { auto });
        if (!done.ok) throw new Error(`${text} ${JSON.stringify(e)} ${done.reason}`);
        ({ text, auto } = done);
      }
      texts.add(text);
    }
    expect([...texts]).toEqual(['topk(10, sum by (y) (rate(a_total{x="a"}[$__rate_interval])))']);
  });
});

/** How the results of a query look: at three times, so that what never changes shows. */
function resultsOf(text: string): readonly Line[][] | null {
  const all = [NOW, NOW - 1300, NOW - 2700].map((t) => linesOf(text, METRICS, t));
  return all.some((x) => x === null) ? null : all.map((x) => [...(x ?? [])]);
}
const same = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
/** All lines have the same number at all times. */
const isFlat = (all: readonly (readonly Line[])[]) => {
  const v = all.flatMap((x) => x.map((l) => l.value));
  return v.length > 3 && v.every((x) => same(x, v[0] ?? NaN));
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
      if (before === null || isDead(before)) continue;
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
        !/^(?:offset|at|change|increase|irate|share|divide|minus|histogram)/.test(edit.fn)
      )
        continue;
      made++;
      expect(isDead(after), what).toBe(false);
      if (!isFlat(before) && !(edit.do === 'add' && edit.fn === 'at'))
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
      const { label, value } = edit;
      const has = (all: readonly Line[][]) =>
        all.every((x) => x.every((l) => l.labels[label] !== undefined));
      if (!has(before) || !has(after)) continue;
      const reading = readProm(e.text).selectors.flatMap((s) =>
        s.matchers.filter((m) => m.label === label),
      );
      if (reading.length === 0) continue;
      made++;
      const on = reading.some((m) => m.op.startsWith('=') && m.values?.includes(value));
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
