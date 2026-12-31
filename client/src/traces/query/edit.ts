import type { Condition, Count, Range, Reading } from './read';

/** Which condition of which `{ … }`. */
export interface Place {
  readonly step: number;
  readonly item: number;
}

export type Edit =
  /** To the first `{ … }`, or another one. One that is there already isn't added again. */
  | { readonly do: 'add'; readonly condition: Condition; readonly step?: number }
  | { readonly do: 'replace'; readonly at: Place; readonly condition: Condition }
  /** "Is" to "isn't", "contains" to "doesn't", and back. */
  | { readonly do: 'negate'; readonly at: Place }
  | { readonly do: 'remove'; readonly at: Place }
  /** "In the same request a step with …". */
  | { readonly do: 'addStep'; readonly conditions: readonly Condition[] }
  | { readonly do: 'removeStep'; readonly step: number }
  /**
   * "Only" on what some step of the request has, maybe not the first. Where the query is about first steps of requests,
   * it is about steps with this value afterwards, and durations are those of the whole request. Where it says more about
   * the first step, the value is asked of a step of its own instead, so that the list stays exact. `within`: the
   * durations that are selected.
   */
  | {
      readonly do: 'only';
      readonly condition: Condition;
      readonly within?: Pick<Range, 'min' | 'max'>;
    }
  /** Numbers over time instead of traces; null: traces again. */
  | { readonly do: 'count'; readonly count: Count | null };

export type Refusal =
  /** It would have to change what is written by hand. */
  | 'by-hand'
  /** Steps of two kinds in one request can be found, but not counted. */
  | 'two-steps'
  /** A variable stands in the place. */
  | 'variable'
  /** No such value, or the field has no such values. */
  | 'value'
  /** There is no such place, or nothing to turn round. */
  | 'nothing-there';

export const whyNot = (_r: Reading, _e: Edit): Refusal | null => null;
export const apply = (r: Reading, _e: Edit): string => r.text;
