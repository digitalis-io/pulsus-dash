/**
 * The condition that the box is about (SRF-084, T09-025 item 6). While the box is open it keeps its place: with its only value
 * taken out the query is without it, and when another one is ticked that stands where the first one stood, in the same step.
 */
import type { Place, Edit } from '../../../traces/query/edit';
import { apply } from '../../../traces/query/edit';
import { sameField, type Field } from '../../../traces/query/field';
import { readQuery, type Condition, type Reading } from '../../../traces/query/read';
import { sameValue, type Value } from '../../../traces/query/value';
import { cleaned, type Put } from './asks';

export interface Slot {
  /** The condition that the box was opened for; null: the first one on the field, or another is made. */
  readonly at: Place | null;
  /** The `{ … }` that another one goes into; one behind the last makes a new one. */
  readonly step: number;
  /** Its only value was taken out: the query that it stood in, its place there, and what the query is without it. */
  readonly gone: {
    readonly before: string;
    readonly at: Place;
    readonly field: Field;
    readonly after: string;
  } | null;
}
export const slotOf = (at: Place | null, step: number): Slot => ({ at, step, gone: null });

/** What becomes of the condition there is; null: it goes, or there stays none. */
export type Make = (now: Condition | null) => Condition | null;

export const conditionAt = (r: Reading, at: Place | null): Condition | null => {
  const i = at === null ? undefined : r.steps[at.step]?.items[at.item];
  return i?.kind === 'condition' ? i.condition : null;
};

export type Op = 'is' | 'isNot' | 'contains' | 'size' | 'has' | 'hasNot';

export function opOf(c: Condition | null): Op | null {
  if (c === null || c.kind === 'first' || c.kind === 'matches') return null;
  if (c.kind === 'range') return 'size';
  if (c.kind === 'contains') return c.not ? null : 'contains';
  if (c.values.length === 1 && c.values[0] === null) return c.not ? 'has' : 'hasNot';
  return c.not ? 'isNot' : 'is';
}

/** Where the condition on a field is that can be changed here: the one of the slot, else the first of its step. */
function placeOf(r: Reading, { at, step }: Slot, field: Field): Place | null {
  const own = conditionAt(r, at);
  if (at !== null && own !== null && own.kind !== 'first' && sameField(own.field, field)) return at;
  const item = (r.steps[step]?.items ?? []).findIndex(
    (i) =>
      i.kind === 'condition' &&
      !i.variable &&
      i.condition.kind !== 'first' &&
      sameField(i.condition.field, field) &&
      opOf(i.condition) !== null,
  );
  return item < 0 ? null : { step, item };
}

export interface Held {
  /** The query to look at: where the condition has gone, the one that it stood in. */
  readonly reading: Reading;
  readonly at: Place | null;
  readonly step: number;
  readonly now: Condition | null;
  /** How it compares; of one that is out, how it did. */
  readonly op: Op | null;
  readonly isGone: boolean;
}

/** What the box shows of a field, in the query as it is by now. */
export function held(s: Slot, field: Field, r: Reading): Held {
  const { gone } = s;
  if (gone !== null && gone.after === r.text && sameField(gone.field, field)) {
    const reading = readQuery(gone.before);
    const op = opOf(conditionAt(reading, gone.at));
    return { reading, at: gone.at, step: gone.at.step, now: null, op, isGone: true };
  }
  const at = placeOf(r, s, field);
  const now = conditionAt(r, at);
  return { reading: r, at, step: at?.step ?? s.step, now, op: opOf(now), isGone: false };
}

/** Puts a condition in the place of the one there is; null: nothing changes. */
export function placed(
  s: Slot,
  field: Field,
  r: Reading,
  make: Make,
): { readonly edit: Put; readonly slot: Slot } | null {
  const h = held(s, field, r);
  const condition = make(h.now);
  const { at } = h;
  if (condition === null) {
    if (at === null || h.isGone) return null;
    const edit: Edit = { do: 'remove', at };
    const after = cleaned(apply(r, edit));
    const isLast = r.steps.length > 1 && r.steps[at.step]?.items.length === 1;
    return {
      edit,
      slot: {
        at: null,
        // With its only condition a step goes, too: another one makes a step again.
        step: isLast ? r.steps.length - 1 : at.step,
        gone: { before: r.text, at, field, after },
      },
    };
  }
  if (at !== null) {
    const edit: Edit = { do: 'replace', at, condition };
    return { edit: h.isGone ? { on: h.reading.text, edit } : edit, slot: slotOf(at, at.step) };
  }
  const { step } = s;
  const isNew = r.steps[step] === undefined && r.kind !== 'empty';
  return {
    edit: isNew ? { do: 'addStep', conditions: [condition] } : { do: 'add', condition, step },
    slot: s,
  };
}

/** A value is ticked, or not any more. None there beside others is one of them. */
export const ticked =
  (field: Field, v: Value, not: boolean): Make =>
  (now) => {
    const isMany = now?.kind === 'is' && now.values.some((x) => x !== null);
    const old = isMany ? now.values : [];
    const rest = old.filter((x) => !sameValue(x, v));
    const values = rest.length < old.length ? rest : [...old, v];
    return values.length === 0 ? null : { kind: 'is', field, not, values };
  };

/**
 * Another way to compare. What there is stays until a value is chosen, a text or a size: nothing else could take its place
 * yet.
 */
export const chosen =
  (field: Field, op: Op): Make =>
  (now) => {
    if (op === 'has' || op === 'hasNot')
      return { kind: 'is', field, not: op === 'has', values: [null] };
    return now?.kind === 'is' &&
      now.values.some((x) => x !== null) &&
      (op === 'is' || op === 'isNot')
      ? { ...now, not: op === 'isNot' }
      : now;
  };
