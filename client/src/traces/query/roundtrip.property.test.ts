/** prop:traceql-roundtrip (SRF-084, T09-024): judged by which steps the made-up source finds (`test/traceqlMeaning.ts`). */
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../test/random';
import { holds, meaningOf, STEPS, type Meaning } from '../../test/traceqlMeaning';
import {
  anyCondition,
  anyCount,
  anyText,
  firstQuery,
  pick,
  some,
  typedQuery,
} from '../../test/traceqlTexts';
import { chipsOf } from './chips';
import { apply, onlyAs, whyNot, type Edit, type Place } from './edit';
import type { Field } from './field';
import { readQuery, type Condition, type Item, type Range, type Reading } from './read';

const ROUNDS = 5000;

const finds = (conditions: readonly Condition[]): number[] =>
  STEPS.flatMap((x, i) => (conditions.every((c) => holds(c, x)) ? [i] : []));

const and = (a: readonly number[] | undefined, b: readonly number[]): number[] =>
  (a ?? []).filter((x) => b.includes(x));

const known = (items: readonly Item[]): Condition[] =>
  items.flatMap((i) => (i.kind === 'condition' ? [i.condition] : []));

/** A bound below and then one above are read as one condition. */
function joined(conditions: readonly Condition[]): Condition[] {
  const out: Condition[] = [];
  for (const c of conditions) {
    const a = out.at(-1);
    if (
      a?.kind === 'range' &&
      c.kind === 'range' &&
      JSON.stringify(a.field) === JSON.stringify(c.field) &&
      a.min !== undefined &&
      a.max === undefined &&
      c.min === undefined
    )
      out[out.length - 1] = { ...a, max: c.max };
    else out.push(c);
  }
  return out;
}

/** Whether no comparison is asked for twice: one that is there isn't added again. */
function eachOnce(conditions: readonly Condition[]): boolean {
  const parts = conditions.flatMap((c): Condition[] =>
    c.kind === 'range' && c.min !== undefined && c.max !== undefined
      ? [
          { kind: 'range', field: c.field, min: c.min },
          { kind: 'range', field: c.field, max: c.max },
        ]
      : [c],
  );
  return new Set(parts.map((p) => JSON.stringify(p))).size === parts.length;
}

/** What the source finds is what the reading says, the parts by hand as the source reads them. */
function expectTrue(r: Reading, m: Meaning): void {
  expect(r.steps).toHaveLength(m.sets.length);
  r.steps.forEach((s, k) => {
    let all = finds(known(s.items));
    for (const i of s.items) {
      if (i.kind === 'hand')
        all = and(meaningOf(`{ ${r.text.slice(i.from, i.to)} }`)?.sets[0], all);
    }
    expect(m.sets[k], r.text).toEqual(all);
  });
}

function anyEdit(r: () => number, q: Reading): Edit {
  const step = Math.floor(r() * Math.max(1, q.steps.length));
  const at: Place = { step, item: Math.floor(r() * Math.max(1, q.steps[step]?.items.length ?? 0)) };
  const condition = anyCondition(r);
  return pick<Edit>(r, [
    { do: 'add', condition, step },
    { do: 'replace', at, condition },
    { do: 'negate', at },
    { do: 'remove', at },
    { do: 'addStep', conditions: [condition, anyCondition(r)] },
    { do: 'removeStep', step },
    { do: 'count', count: r() < 0.3 ? null : anyCount(r) },
  ]);
}

describe('prop:traceql-roundtrip', () => {
  it('what controls ask for comes back from the text, each value with its type', () => {
    const r = mulberry32(1);
    let strict = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const steps = some(r, 1, 3, () => some(r, 1, 4, () => anyCondition(r)));
      const count = steps.length === 1 && r() < 0.5 ? anyCount(r) : null;
      let text = '';
      const press = (e: Edit): void => {
        expect(whyNot(readQuery(text), e), text).toBeNull();
        text = apply(readQuery(text), e);
      };
      steps.forEach((conditions, step) => {
        if (step > 0) press({ do: 'addStep', conditions });
        else for (const condition of conditions) press({ do: 'add', condition });
      });
      // A step that is there already isn't added again.
      if (readQuery(text).steps.length < steps.length) continue;
      text = apply(readQuery(text), { do: 'count', count });
      const q = readQuery(text);
      expect(q.steps.map((s) => s.items.filter((i) => i.kind === 'hand'))).toEqual(
        steps.map(() => []),
      );
      // One that is there already isn't added again, and a pair may be there as one: compared by what they find below.
      if (steps.every(eachOnce) && q.steps.length === steps.length) {
        const [got, want] = [q.steps.map((s) => known(s.items)), steps.map(joined)];
        if (got.every((s, k) => s.length === want[k]?.length)) {
          strict++;
          expect(got, text).toEqual(want);
        }
      }
      expect(q.tail === null ? null : q.tail.kind === 'count' && q.tail.count).toEqual(count);
      const m = meaningOf(text);
      if (m === null) throw new Error(`refused: ${text}`);
      expect(m.sets, text).toEqual(steps.map(finds));
      expectTrue(q, m);
    }
    expect(strict).toBeGreaterThan(ROUNDS * 0.9);
  });

  it('a typed query is read as the source reads it, or left by hand', () => {
    const r = mulberry32(2);
    let whole = 0;
    let read = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = typedQuery(r);
      const m = meaningOf(text);
      const q = readQuery(text);
      if (m === null || q.kind !== 'query') continue;
      whole++;
      expectTrue(q, m);
      if (q.steps.every((s) => s.items.every((i) => i.kind === 'condition'))) read++;
      if (q.tail?.kind === 'count') {
        const { measure, by, keep } = q.tail.count;
        expect(m.counted?.fn).toMatch(new RegExp(`^${measure.of}(?:_over_time)?$`));
        expect(m.counted?.by).toHaveLength(by.length);
        expect(m.counted?.at).toEqual('at' in measure ? measure.at : []);
        expect(m.counted?.keep).toBe(keep === null ? 0 : keep.which === 'top' ? keep.n : -keep.n);
      } else expect(m.counted, text).toBeNull();
    }
    expect(whole).toBeGreaterThan(ROUNDS / 3);
    expect(read).toBeGreaterThan(ROUNDS / 10);
  });

  it('reads any text without throwing, and its parts have their places', () => {
    const r = mulberry32(3);
    for (let n = 0; n < ROUNDS; n++) {
      const text = anyText(r);
      const q = readQuery(text);
      expect(q.text).toBe(text);
      let at = 0;
      const pass = (p: { from: number; to: number }, between: RegExp) => {
        expect(p.from).toBeGreaterThanOrEqual(at);
        expect(text.slice(at, p.from), text).toMatch(between);
        at = p.to;
      };
      q.steps.forEach((s, k) => {
        pass({ from: s.from, to: s.from + 1 }, k === 0 ? /^\s*$/ : /^\s*&&\s*$/);
        s.items.forEach((i, j) => {
          pass(i, j === 0 ? /^\s*$/ : /^\s*&&\s*$/);
        });
        pass({ from: s.to - 1, to: s.to }, /^\s*$/);
      });
      if (q.tail !== null) pass(q.tail, /^\s*$/);
      if (q.kind !== 'hand') expect(text.slice(at)).toMatch(/^\s*$/);
      const chips = chipsOf(q);
      expect(chips.steps.flat()).toHaveLength(q.steps.flatMap((s) => s.items).length);
      expect(chips.hand === null).toBe(q.kind !== 'hand' && q.tail?.kind !== 'hand');
    }
  });

  it('an edit does what it says to what is found, or leaves the text', () => {
    const r = mulberry32(4);
    const done: Record<string, number> = {};
    for (let n = 0; n < ROUNDS * 4; n++) {
      const text = anyText(r);
      const q = readQuery(text);
      const e = anyEdit(r, q);
      const after = apply(q, e);
      if (whyNot(q, e) !== null) {
        expect(after).toBe(text);
        continue;
      }
      expect(q.kind).not.toBe('hand');
      // What is by hand and not touched stands there word for word.
      if (e.do === 'add' || e.do === 'addStep' || e.do === 'negate' || e.do === 'replace') {
        for (const i of q.steps.flatMap((s) => s.items))
          if (i.kind === 'hand') expect(after).toContain(text.slice(i.from, i.to));
      }
      const m = q.kind === 'empty' ? meaningOf('{ }') : meaningOf(text);
      if (
        m === null ||
        after.trim() === '' ||
        after.includes('histogram_over_time(trace:duration)')
      )
        continue;
      const own = 'at' in e ? q.steps[e.at.step]?.items[e.at.item] : undefined;
      const now = meaningOf(after);
      if (now === null) throw new Error(`${text} → ${after}: ${JSON.stringify(e)}`);
      done[e.do] = (done[e.do] ?? 0) + 1;
      const others = (s: number) => m.sets.filter((_, k) => k !== s);
      switch (e.do) {
        case 'add': {
          const { step = 0 } = e;
          expect(now.sets[step], after).toEqual(and(m.sets[step], finds([e.condition])));
          expect(now.sets.filter((_, k) => k !== step)).toEqual(others(step));
          expect(now.counted).toEqual(m.counted);
          break;
        }
        case 'addStep': {
          const more = finds(e.conditions);
          if (after === text) {
            expect(m.sets, after).toContainEqual(more);
            break;
          }
          const first = q.steps.every((s) => s.items.length === 0) && q.steps.length < 2;
          expect(now.sets, after).toEqual(first ? [more] : [...m.sets, more]);
          break;
        }
        case 'remove':
        case 'replace': {
          const without = apply(q, { do: 'remove', at: e.at });
          const left = readQuery(without).steps.length === q.steps.length;
          const all = STEPS.map((_, i) => i);
          const rest = left ? meaningOf(without)?.sets[e.at.step] : all;
          if (e.do === 'replace')
            expect(now.sets[e.at.step], after).toEqual(and(rest, finds([e.condition])));
          else if (own?.kind === 'condition')
            expect(m.sets[e.at.step], after).toEqual(and(rest, finds([own.condition])));
          break;
        }
        case 'negate': {
          if (own?.kind !== 'condition' || !('not' in own.condition)) throw new Error(after);
          const without = apply(q, { do: 'remove', at: e.at });
          const left = readQuery(without).steps.length === q.steps.length;
          const rest = left ? meaningOf(without)?.sets[e.at.step] : STEPS.map((_, i) => i);
          const opposite = { ...own.condition, not: !own.condition.not };
          expect(now.sets[e.at.step], `${text} → ${after}`).toEqual(and(rest, finds([opposite])));
          break;
        }
        case 'removeStep':
          expect(now.sets, after).toEqual(
            m.sets.length === 1 ? [STEPS.map((_, i) => i)] : others(e.step),
          );
          break;
        case 'count':
          expect(now.sets, after).toEqual(m.sets);
          expect(now.counted === null).toBe(e.count === null);
      }
    }
    for (const what of ['add', 'replace', 'negate', 'remove', 'addStep', 'removeStep', 'count'])
      expect([what, (done[what] ?? 0) > 100]).toEqual([what, true]);
  });

  it('“only” finds the requests with the value and nothing else, or is refused', () => {
    const r = mulberry32(6);
    const done: Record<string, number> = {};
    const DURATION: Field = { intrinsic: 'duration' };
    const WHOLE: Field = { intrinsic: 'trace:duration' };
    for (let n = 0; n < ROUNDS * 2; n++) {
      const text = r() < 0.7 ? firstQuery(r) : anyText(r);
      const q = readQuery(text);
      const condition = anyCondition(r);
      const within: Pick<Range, 'min' | 'max'> =
        r() < 0.5 ? {} : { min: { value: { type: 'duration', value: '1s' }, closed: false } };
      const e: Edit = { do: 'only', condition, within };
      const after = apply(q, e);
      const steps = q.steps.map((s) => known(s.items));
      const of = steps.findIndex((s) => s.some((c) => c.kind === 'first'));
      if (whyNot(q, e) !== null) {
        expect(after).toBe(text);
        continue;
      }
      // What follows would be about other steps than before.
      if (of >= 0 && after !== text) expect(q.tail, `${text} → ${after}`).toBeNull();
      const m = q.kind === 'empty' ? meaningOf('{ }') : meaningOf(text);
      if (m === null) continue;
      const now = meaningOf(after);
      if (now === null) throw new Error(`${text} → ${after}`);
      const as = onlyAs(q);
      if (as === null) throw new Error(text);
      done[as] = (done[as] ?? 0) + 1;
      const range = (field: Field): Condition[] =>
        within.min === undefined ? [] : [{ kind: 'range', field, ...within }];
      const want = m.sets.map((x) => [...x]);
      if (as === 'here') want[0] = and(want[0], finds([condition, ...range(DURATION)]));
      else if (as === 'instead') {
        const lengths = (steps[of] ?? []).filter((c) => c.kind === 'range');
        want[of] = finds([
          condition,
          ...lengths.map((c) => ({ ...c, field: WHOLE })),
          ...range(WHOLE),
        ]);
      } else {
        const own = of < 0 ? [condition, ...range(WHOLE)] : [condition];
        if (of >= 0) want[of] = and(want[of], finds(range(DURATION)));
        want.push(finds(own));
      }
      // A step that is there already isn't asked for twice.
      const twice = as === 'beside' && now.sets.length < want.length;
      if (twice) {
        const last = want.pop();
        expect(want, after).toContainEqual(last);
      }
      expect(now.sets, `${text} → ${after}`).toEqual(want);
      expect(now.counted).toEqual(m.counted);
      if (as !== 'instead' && condition.kind !== 'first')
        expect(apply(readQuery(after), e), 'the same again').toBe(after);
    }
    for (const as of ['here', 'instead', 'beside'])
      expect([as, (done[as] ?? 0) > 200]).toEqual([as, true]);
  });

  it('what is added can be taken out again, and the text is as it was', () => {
    const r = mulberry32(5);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = typedQuery(r);
      const q = readQuery(text);
      const [step] = q.steps;
      const last = step?.items.at(-1);
      // Into braces with nothing in them, or round an `||`, it puts more than itself.
      if (step === undefined || last === undefined || (last.kind === 'hand' && last.either))
        continue;
      done++;
      const condition: Condition = {
        kind: 'is',
        field: { scope: 'span', key: 'new' },
        not: false,
        values: [null],
      };
      const more = readQuery(apply(q, { do: 'add', condition }));
      expect(apply(more, { do: 'remove', at: { step: 0, item: step.items.length } })).toBe(text);
    }
    expect(done).toBeGreaterThan(ROUNDS / 2);
  });
});
