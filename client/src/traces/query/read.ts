import type { Field } from './field';
import type { Value } from './value';

/** A stretch of a text: UTF-16 offsets, `to` excluded. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface Bound {
  readonly value: Value;
  /** The value itself is inside. */
  readonly closed: boolean;
}

export type Condition =
  /** One of the values; with `not` another one than these. Null: the step hasn't got it; so "not null" is "has it". */
  | {
      readonly kind: 'is';
      readonly field: Field;
      readonly not: boolean;
      readonly values: readonly (Value | null)[];
    }
  | {
      readonly kind: 'contains';
      readonly field: Field;
      readonly not: boolean;
      readonly text: string;
    }
  /** A pattern that the whole text meets. No control writes one. */
  | {
      readonly kind: 'matches';
      readonly field: Field;
      readonly not: boolean;
      readonly pattern: string;
    }
  /** Above `min`, below `max`, or both. */
  | {
      readonly kind: 'range';
      readonly field: Field;
      readonly min?: Bound | undefined;
      readonly max?: Bound | undefined;
    }
  /** The step that begins the request. */
  | { readonly kind: 'first' };

export type Range = Extract<Condition, { kind: 'range' }>;

export interface Known extends Span {
  readonly kind: 'condition';
  readonly condition: Condition;
  /** The server puts something else in the place of a piece of it, so its value isn't rewritten. */
  readonly variable: boolean;
}

export interface Hand extends Span {
  readonly kind: 'hand';
  /** Conditions joined by `||`, which need brackets before another is added. */
  readonly either: boolean;
}

export type Item = Known | Hand;

/** `{ … }`: what one step meets. All of them are met by steps of the same request. */
export interface Step extends Span {
  /** Joined by `&&`. */
  readonly items: readonly Item[];
}

/** What is made of a number of the steps. */
export type Numeric = 'sum' | 'avg' | 'min' | 'max' | 'histogram' | 'quantile';

export type Measure =
  /** Steps a second, or steps. */
  | { readonly of: 'rate' | 'count' }
  | { readonly of: Exclude<Numeric, 'quantile'>; readonly field: Field }
  | {
      readonly of: 'quantile';
      readonly field: Field;
      /** 0 to 1. */
      readonly at: readonly number[];
    };

/** Numbers over time instead of traces. */
export interface Count {
  readonly measure: Measure;
  readonly by: readonly Field[];
  /** The `n` highest or lowest lines alone; null: all. */
  readonly keep: { readonly which: 'top' | 'bottom'; readonly n: number } | null;
}

/** What follows the first `|`, that included. */
export type Tail = Span &
  ({ readonly kind: 'count'; readonly count: Count } | { readonly kind: 'hand' });

export interface Reading {
  readonly text: string;
  /** `hand`: nothing of it is read. */
  readonly kind: 'empty' | 'query' | 'hand';
  /** One or more of a `query`. */
  readonly steps: readonly Step[];
  readonly tail: Tail | null;
}

export const readQuery = (text: string): Reading => ({
  text,
  kind: 'empty',
  steps: [],
  tail: null,
});
export const readValue = (text: string): Value | null | undefined => ({
  type: 'bool',
  value: text,
});
