/** Edits of a log query that counts (T09-027). Not written yet. */
import type { Span, Splice } from '../change';
import type { Measure, Top } from './counting';
import type { Edit, EditOptions, FieldParser, FieldRef, Refusal } from './edit';

export type CountEdit =
  | Edit
  /** What is counted; null for the lines themselves. `field` of a number: where it is. */
  | { readonly do: 'measure'; readonly measure: Measure | null; readonly field?: FieldRef }
  /** One curve for each value. Of lines: of their rate. `many`: it has so many values that only the ten highest are shown. */
  | { readonly do: 'group'; readonly field: FieldRef; readonly many?: boolean }
  /** No longer for each value of this label; without `name`, of none. */
  | { readonly do: 'ungroup'; readonly name?: string }
  | { readonly do: 'top'; readonly top: Top | null }
  /** Of a count that one unreadable line is enough to refuse: deals with these lines as a count made here does. */
  | { readonly do: 'protect' };

export type CountRefusal =
  | Refusal
  /** There are several lists of lines, and nobody can tell which is meant. */
  | 'several'
  /** Lines alone have no highest: choose what to count first. */
  | 'no-count'
  /** Every line would be a curve of its own: choose a label to group by first. */
  | 'ungrouped'
  /** Not a whole number from 1 to 1000. */
  | 'top';

/** What was set for the person and not by them. It goes along with what it was set for. */
export interface SetForYou {
  /** Counting by rate, since lines can't be grouped. */
  readonly rate: boolean;
  /** The label with many values that the ten highest were set for. */
  readonly top: string | null;
}

/** A query, with what is known of how it was made. Only the text, once a person has changed that. */
export interface CountWritten {
  readonly text: string;
  readonly added: readonly FieldParser[];
  readonly set: SetForYou;
}

export interface CountEdited extends CountWritten {
  readonly ok: true;
  /** What to replace in the text before, in its order; none when the query said so already. */
  readonly splices: readonly Splice[];
  /** The same in the new text, to light up. */
  readonly stretches: readonly Span[];
}

export type CountEditResult = CountEdited | { readonly ok: false; readonly reason: CountRefusal };

export interface CountEditOptions extends EditOptions {
  /** What a new function looks back over. */
  readonly range?: string | undefined;
}

export const editCount = (
  query: string | CountWritten,
  edits: CountEdit | readonly CountEdit[],
  options: CountEditOptions = {},
): CountEditResult => ({
  ok: false,
  reason: [query, edits, options].length > 0 ? 'metric' : 'by-hand',
});
