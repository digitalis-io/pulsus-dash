/** `prop:prom-read` and `prop:prom-edit` (T09-020). */
import { describe, expect, it } from 'vitest';
import { madeFacts } from '../../../test/promFacts';
import { linesOf } from '../../../test/promMeaning';
import { anyEdit, anyQuery, anyText, METRICS, pick } from '../../../test/promTexts';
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
      // The database would refuse the text as it was: a side has several lines for a pair.
      if (!back.ok && back.reason === 'manyToMany' && linesOf(q, METRICS) === null) continue;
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
