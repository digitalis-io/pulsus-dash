/** The conditions of a trace query as chips (SRF-084): what each says, where it stands, and what a press may do to it. */
import { tc, tracesQueryMessages } from '../../i18n/messages.tracesQuery';
import { canNegate, type onlyAs, type Place, type Refusal } from './edit';
import { fieldText, sameField, type Field } from './field';
import type { Bound, Condition, Item, Reading, Span } from './read';
import { valueOf, type Value, type ValueType } from './value';

export type ChipAction = 'remove' | 'negate' | 'replace';

export interface Chip extends Span {
  /** Null: all of the text, or what follows its conditions. */
  readonly at: Place | null;
  /** In words, such as “duration over 2s”. */
  readonly words: string;
  /** The field as the query writes it, with its scope; null: it is about none. */
  readonly field: string | null;
  /** Null: written by hand. */
  readonly condition: Condition | null;
  readonly can: readonly ChipAction[];
}

const SHOWN = 3;

const INTRINSICS = Object.entries(tracesQueryMessages).flatMap(([id, said]) =>
  id.startsWith('field.') ? [said] : [],
) as readonly string[];

/** A field in words: its scope is said where the name could mean something that every step has, or one of `others`. */
export function fieldWords(f: Field, others: readonly Field[] = []): string {
  if ('intrinsic' in f) return tc(`field.${f.intrinsic}`);
  const twice = others.some((o) => 'key' in o && o.key === f.key && !sameField(o, f));
  return twice || INTRINSICS.includes(f.key) ? tc(`in.${f.scope}`, { field: f.key }) : f.key;
}

const LIKE_ANOTHER: readonly ValueType[] = ['int', 'float', 'bool', 'duration', 'keyword'];

/** A value in words. A text that could be taken for something else, a number, none or a list, is in quotes. */
export function valueWords(v: Value | null): string {
  if (v === null) return tc('none');
  const { type, value: text } = v;
  if (type !== 'string') return text;
  if (text === '') return tc('empty');
  const alike =
    text !== text.trim() ||
    text === tc('none') ||
    text === tc('empty') ||
    [', ', tc('or', { a: '', b: '' }), '“'].some((x) => text.includes(x)) ||
    LIKE_ANOTHER.some((t) => valueOf(t, text) !== null);
  return alike ? tc('quoted', { text }) : text;
}

/** “a, b or c”, the rest of many as a number. */
function anyOf(values: readonly (Value | null)[]): string {
  const shown = values.slice(0, values.length > SHOWN + 1 ? SHOWN : SHOWN + 1).map(valueWords);
  if (shown.length < values.length) shown.push(tc('more', { n: values.length - shown.length }));
  const last = shown.pop() ?? '';
  return shown.length === 0 ? last : tc('or', { a: shown.join(', '), b: last });
}

const size = (b: Bound | undefined): string => (b === undefined ? '' : valueWords(b.value));

/** `others`: the fields of the query, so that two of one name are told apart. */
export function conditionWords(c: Condition, others: readonly Field[] = []): string {
  if (c.kind === 'first') return tc('first');
  const field = fieldWords(c.field, others);
  switch (c.kind) {
    case 'is': {
      const [only, ...more] = c.values;
      if (more.length === 0) {
        if (only === null) return tc(c.not ? 'has' : 'hasNot', { field });
        if ('intrinsic' in c.field && c.field.intrinsic === 'status' && only?.value === 'error')
          return tc(c.not ? 'notFailed' : 'failed');
      }
      return tc(c.not ? 'isNot' : 'is', { field, values: anyOf(c.values) });
    }
    case 'contains':
      return tc(c.not ? 'containsNot' : 'contains', { field, text: c.text });
    case 'matches':
      return tc(c.not ? 'matchesNot' : 'matches', { field, text: c.pattern });
    case 'range': {
      const { min, max } = c;
      const above = min?.closed === true ? 'atLeast' : 'above';
      const below = max?.closed === true ? 'atMost' : 'below';
      if (max === undefined) return tc(above, { field, value: size(min) });
      if (min === undefined) return tc(below, { field, value: size(max) });
      const both = min.closed
        ? max.closed
          ? 'atLeastAtMost'
          : 'atLeastBelow'
        : max.closed
          ? 'aboveAtMost'
          : 'aboveBelow';
      return tc(both, { field, min: size(min), max: size(max) });
    }
  }
}

/** What "only" will do with its value. */
export const onlyWords = (as: NonNullable<ReturnType<typeof onlyAs>>): string => tc(`only.${as}`);

/** Why a control is off. */
export const whyWords = (why: Refusal): string => tc(`why.${why}`);

const fieldOf = (i: Item): Field | null =>
  i.kind === 'condition' && 'field' in i.condition ? i.condition.field : null;

function chipOf(i: Item, at: Place, others: readonly Field[]): Chip {
  const { from, to } = i;
  if (i.kind === 'hand')
    return { at, words: tc('hand'), field: null, condition: null, can: ['remove'], from, to };
  const { condition, variable } = i;
  const field = fieldOf(i);
  const written = field === null ? null : fieldText(field);
  const can: ChipAction[] = ['remove'];
  if (canNegate(condition)) can.push('negate');
  if (!variable) can.push('replace');
  return { at, words: conditionWords(condition, others), field: written, condition, can, from, to };
}

/**
 * The chips of a query, a list for each `{ … }`. `hand` is for what isn't read beside them: all of the text, or what
 * follows them; its words are in the text from `from` to `to`.
 */
export function chipsOf(r: Reading): {
  readonly steps: readonly (readonly Chip[])[];
  readonly hand: Chip | null;
} {
  const others = r.steps.flatMap((s) => s.items.flatMap((i) => fieldOf(i) ?? []));
  const steps = r.steps.map((s, step) =>
    s.items.map((i, item) => chipOf(i, { step, item }, others)),
  );
  const own =
    r.kind === 'hand' ? { from: 0, to: r.text.length } : r.tail?.kind === 'hand' ? r.tail : null;
  if (own === null) return { steps, hand: null };
  // What follows the conditions can go (`count: null`); all of the text can't, it has nothing beside it.
  const can: ChipAction[] = r.kind === 'hand' ? [] : ['remove'];
  const { from, to } = own;
  return {
    steps,
    hand: { at: null, words: tc('hand'), field: null, condition: null, can, from, to },
  };
}
