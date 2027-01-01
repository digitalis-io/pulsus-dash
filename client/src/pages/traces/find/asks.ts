/**
 * What the find page asks for a query (SRF-040, SRF-084, plan of the traces §4.6): the picture and the list by an attribute
 * where the source can count the query, else the traces of one search; and what a press on the page makes of its text.
 */
import type { TraceAttribute } from '../../../api/traces';
import type { TraceSelected } from '../../../state/tracesParams';
import { apply, conditionText, whyNot, type Edit, type Refusal } from '../../../traces/query/edit';
import { sameField, type Field } from '../../../traces/query/field';
import {
  FIRST,
  readQuery,
  type Condition,
  type Range,
  type Reading,
} from '../../../traces/query/read';
import { durationText, sameValue, type Value } from '../../../traces/query/value';

/** What the page begins with, and where a query is blank: requests, by their first steps. */
export const START = `{ ${FIRST} }`;

/** Nothing typed is the beginning. */
export const asked = (q: string): string => (q.trim() === '' ? START : q);

export const DURATION: Field = { intrinsic: 'duration' };
export const WHOLE: Field = { intrinsic: 'trace:duration' };
const STATUS: Field = { intrinsic: 'status' };
export const FAILED: Condition = {
  kind: 'is',
  field: STATUS,
  not: false,
  values: [{ type: 'keyword', value: 'error' }],
};

/** Why the source can't count it; null: it can. */
export type Uncounted = 'two-steps' | 'by-hand';

export function uncounted(r: Reading): Uncounted | null {
  if (r.kind === 'hand' || r.tail?.kind === 'hand') return 'by-hand';
  return r.steps.length > 1 ? 'two-steps' : null;
}

/** The `{ … }` without what is made of its steps. */
export function stepsText(r: Reading): string {
  const [step] = r.steps;
  return uncounted(r) !== null || step === undefined ? r.text : r.text.slice(step.from, step.to);
}

/** What is counted: requests, by their first steps or because whole ones are measured, or steps. */
export const isOfRequests = (r: Reading): boolean => uncounted(r) !== null || hasFirst(r, 0);

export const pictureText = (r: Reading): string =>
  `${stepsText(r)} | histogram_over_time(duration)`;

const bound = (ns: number) => {
  const text = durationText(Math.round(ns));
  return text === null ? null : ({ type: 'duration', value: text } as const);
};

/** The durations of a selection as the ends of a range. */
function ends({ min, max }: Pick<TraceSelected, 'min' | 'max'>): Pick<Range, 'min' | 'max'> {
  const [from, to] = [min > 0 ? bound(min) : null, bound(max)];
  return {
    ...(from === null ? {} : { min: { value: from, closed: false } }),
    ...(to === null ? {} : { max: { value: to, closed: true } }),
  };
}

/** `ns` in three digits, so that a person can read it. */
function rough(ns: number, round: (x: number) => number): number {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, ns))) - 2);
  return round(ns / unit) * unit;
}
/** The same for the text: a little wider, in round numbers. */
export const roundly = ({ min, max }: Pick<TraceSelected, 'min' | 'max'>) => ({
  min: rough(min, Math.floor),
  max: rough(max, Math.ceil),
});

/** The durations of a selection as a condition of the query. */
export const durationsOf = (sel: TraceSelected): Range => ({
  kind: 'range',
  field: DURATION,
  ...ends(roundly(sel)),
});

export const searchText = (r: Reading, sel: TraceSelected | null): string => {
  const text = stepsText(r);
  return sel === null
    ? text
    : apply(readQuery(text), {
        do: 'add',
        condition: { kind: 'range', field: DURATION, ...ends(sel) },
      });
};

export const isAbout = (f: Field, by: Field): boolean =>
  sameField(f, by) || ('key' in f && 'key' in by && f.scope === 'any' && f.key === by.key);

/** Whether a condition on the first step is one on its whole request, so that it holds for all its steps. */
export const isOfAll = (c: Condition): boolean =>
  c.kind !== 'first' &&
  'intrinsic' in c.field &&
  ['trace:duration', 'trace:id', 'rootName'].includes(c.field.intrinsic);

/** What the list by an attribute asks for each condition of the query; null: it is left out. */
const listed = (r: Reading, by: TraceAttribute): readonly (string | null)[] => {
  const ofFirst = isOfRequests(r);
  return (r.steps[0]?.items ?? []).map((i) => {
    const own = r.text.slice(i.from, i.to);
    if (i.kind === 'hand') return ofFirst ? null : own;
    const { condition: c } = i;
    if (c.kind === 'first' || isAbout(c.field, by) || sameField(c.field, STATUS)) return null;
    if (ofFirst && c.kind === 'range' && sameField(c.field, DURATION))
      return conditionText({ ...c, field: WHOLE });
    return ofFirst && !isOfAll(c) ? null : own;
  });
};

/** Every step. */
export const ANY = '{ }';

/**
 * What the list by an attribute counts: the steps that the query's other conditions leave, so that it always shows what else
 * there is to choose. Not whether they failed, since the list tells how many did. What is asked of the first step alone says
 * nothing about the others, but for the duration, which is that of the request.
 */
export function listText(r: Reading, by: TraceAttribute): string {
  const kept = listed(r, by).filter((x) => x !== null);
  return kept.length === 0 ? ANY : `{ ${kept.join(' && ')} }`;
}

/** Which conditions of the query the list leaves out, by their places: to be said, as they stand on the screen. */
export const leftOut = (r: Reading, by: TraceAttribute): readonly number[] =>
  listed(r, by).flatMap((x, at) => {
    const i = r.steps[0]?.items[at];
    return x === null && !(i?.kind === 'condition' && i.condition.kind === 'first') ? [at] : [];
  });

const KIND: Field = { intrinsic: 'kind' };
const ANSWERS: Condition = {
  kind: 'is',
  field: KIND,
  not: false,
  values: ['server', 'consumer'].map((value) => ({ type: 'keyword', value })),
};

/**
 * The same for the values of where steps ran, of those steps alone that answer somebody: how fast a place is says how long
 * its callers waited, not how short most of its inner steps are. Null: `by` is another thing, or the query asks for a kind.
 */
export function answersText(list: string, by: TraceAttribute): string | null {
  if (!('key' in by) || by.scope !== 'resource') return null;
  const r = readQuery(list);
  const items = r.steps[0]?.items ?? [];
  const hasKind = items.some(
    (i) =>
      i.kind === 'hand' || (i.condition.kind !== 'first' && sameField(i.condition.field, KIND)),
  );
  return hasKind ? null : apply(r, { do: 'add', condition: ANSWERS });
}

/** One `{ … }` without its conditions on `field`: what is counted to offer other values of it. */
export function besides(r: Reading, step: number, field: Field): string {
  const kept = (r.steps[step]?.items ?? []).filter(
    (i) => i.kind === 'hand' || i.condition.kind === 'first' || !isAbout(i.condition.field, field),
  );
  const parts = kept.map((i) => r.text.slice(i.from, i.to));
  return parts.length === 0 ? ANY : `{ ${parts.join(' && ')} }`;
}

export const hasFirst = (r: Reading, step: number): boolean =>
  r.steps[step]?.items.some((i) => i.kind === 'condition' && i.condition.kind === 'first') ?? false;

/** The one value of `by` that is asked for; undefined for none or several. */
export function chosenOf(r: Reading, by: TraceAttribute): Value | null | undefined {
  for (const { items } of r.steps)
    for (const i of items)
      if (i.kind === 'condition' && i.condition.kind === 'is' && isAbout(i.condition.field, by)) {
        const { not, values } = i.condition;
        if (!not && values.length === 1) return values[0];
      }
  return undefined;
}

/**
 * A press on a value of the list: only the steps with it, in place of another one; or, when it is chosen already, without
 * it.
 */
export function pressEdit(
  r: Reading,
  by: TraceAttribute,
  value: Value | null,
  sel: TraceSelected | null,
): Edit {
  const condition: Condition = { kind: 'is', field: by, not: false, values: [value] };
  for (const [step, { items }] of r.steps.entries())
    for (const [item, i] of items.entries()) {
      if (i.kind !== 'condition' || i.condition.kind !== 'is' || i.condition.not) continue;
      if (!isAbout(i.condition.field, by)) continue;
      const at = { step, item };
      const [now, ...more] = i.condition.values;
      return more.length > 0 || now === undefined || !sameValue(now, value)
        ? { do: 'replace', at, condition }
        : { do: 'remove', at };
    }
  return sel === null
    ? { do: 'only', condition }
    : { do: 'only', condition, within: ends(roundly(sel)) };
}

/** An edit of the query as it is, or of the one that `on` gives, which it takes the place of. */
export type Put = Edit | { readonly on: string; readonly edit: Edit };
/**
 * An edit, or what makes one of the query as it is by then: two quick presses may come before the page has drawn the first.
 */
export type Press = Put | ((r: Reading) => Put | null);

/** Edits one after the other; or why one of them can't be made, and then none is. Null changes nothing. */
export function through(
  text: string,
  edits: readonly Press[],
): { readonly text: string } | { readonly refused: Refusal } {
  let now = text;
  for (const e of edits) {
    const own = typeof e === 'function' ? e(readQuery(now)) : e;
    if (own === null) continue;
    const { on, edit } = 'on' in own ? own : { on: now, edit: own };
    const r = readQuery(on);
    const why = whyNot(r, edit);
    if (why !== null) return { refused: why };
    now = apply(r, edit);
  }
  return { text: now };
}

/** Without a condition nobody looks for anything: the page begins again. */
export function cleaned(text: string): string {
  const r = readQuery(text);
  return r.kind === 'query' && r.tail === null && r.steps.every((s) => s.items.length === 0)
    ? START
    : text;
}
