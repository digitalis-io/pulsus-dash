/** A reader for log queries that count (T09-027). Not written yet. */
import type { LogQuery, Span, Stage } from './read';

/** How the number is written in the field: plain, or as a duration or a size. */
export type NumberAs = 'number' | 'duration' | 'bytes';

/** What is counted of the lines, or of a number that each of them has. */
export type Measure =
  | { readonly of: 'lines' | 'rate' }
  | {
      readonly of: 'avg' | 'min' | 'max' | 'sum';
      readonly field: string;
      readonly as: NumberAs;
    }
  /** `at`: 0.95 for what 95 of 100 stay under. */
  | {
      readonly of: 'quantile';
      readonly at: number;
      readonly field: string;
      readonly as: NumberAs;
    };

export interface Top {
  readonly which: 'top' | 'bottom';
  readonly n: number;
}

/** `by (a, b)`. */
export interface Grouping extends Span {
  readonly how: 'by' | 'without';
  readonly names: readonly string[];
  /** The places of the names. */
  readonly items: readonly Span[];
}

/** A function or an aggregation with its brackets, its grouping aside. */
export interface Call extends Span {
  /** In small letters. */
  readonly fn: string;
  readonly nameAt: Span;
  /** Its opening round bracket. */
  readonly open: number;
  /** The number before the lines. */
  readonly param: Span | null;
  readonly group: Grouping | null;
}

/** The stages before the function that deal with lines that can't be read, and with labels that nobody asked for. */
export interface Guard extends Span {
  /** `| drop __error__, …`. */
  readonly drop: Span | null;
  /** `| keep …`, with the names it keeps. */
  readonly keep: (Span & { readonly names: readonly string[] }) | null;
}

/** One list of lines in a query, and the function that is directly round it. */
export interface Part {
  /** The lines, without what is below. Its places are those of the whole text. */
  readonly lines: LogQuery;
  readonly guard: Guard | null;
  /** `| unwrap f`. */
  readonly number:
    | (Span & {
        readonly field: string;
        /** Null for any other conversion. */ readonly as: NumberAs | null;
      })
    | null;
  /** `| __error__=""` right after it. */
  readonly clean: Span | null;
  /** Further conditions after the number: written by hand. */
  readonly after: readonly Stage[];
  /** `[5m]`, with its brackets. `text`: without. */
  readonly range: (Span & { readonly text: string }) | null;
  /** Null when what is round the lines has another form. */
  readonly call: Call | null;
  /** The aggregation round the function. */
  readonly across: Call | null;
}

export interface CountReading {
  readonly text: string;
  /**
   * `lines`: a query for lines, or the beginning of one. `count`: all of it is read. `around`: what is round the one list of
   * lines is written by hand. `several`: more lists of lines than one. `hand`: it can't be read.
   */
  readonly kind: 'empty' | 'lines' | 'count' | 'around' | 'several' | 'hand';
  /** The lists of lines; of `hand` none. */
  readonly parts: readonly Part[];
  readonly top: (Top & { readonly call: Call }) | null;
  /** All but the spaces around it; of `hand` the place where reading ends. */
  readonly at: Span;
}

export const readCount = (text: string): CountReading => ({
  text,
  kind: 'hand',
  parts: [],
  top: null,
  at: { from: 0, to: text.length },
});
export const measureOf = (p: Part, text: string): Measure | null => (p.call && text ? null : null);
export const groupOf = (p: Part): Grouping | null => p.call?.group ?? null;
export const unreadOf = (p: Part): 'counted' | 'left-out' | 'refused' | null =>
  p.call ? 'refused' : null;
