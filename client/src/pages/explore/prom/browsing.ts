/** What the four lists of the PromQL page share: the text as it reads now, what is known of the data, and how to press. */
import {
  editProm,
  type AutoStep,
  type PromEdit,
  type PromEdited,
} from '../../../editor/lang/promql/edit';
import type { PromReading, Selector } from '../../../editor/lang/promql/read';
import type { Need } from '../../../explore/prom/asked';
import { factsFor, type FactNeed } from '../../../explore/prom/facts';
import type { Metrics } from '../../../explore/prom/metrics';
import type { PromScope } from '../../../explore/prom/reads';

export interface Browsing {
  readonly scope: PromScope;
  /** The text as it stands. */
  readonly reading: PromReading;
  readonly auto: readonly AutoStep[];
  /** What functions that were chosen ask of a metric. */
  readonly need: Need | null;
  /** The side of the query that the lists are about; null: all. */
  readonly at: number | null;
  /** The selectors of that. */
  readonly selectors: readonly Selector[];
  /** Those of the text that has rested: what is read is about these. */
  readonly rested: readonly Selector[];
  readonly metrics: Metrics;
  /** The source has more metrics than were read. */
  readonly isCut: boolean;
  /** The names of the metrics in the text. */
  readonly named: readonly string[];
  /** The words of the search over all lists. */
  readonly all: string;
  readonly press: (...edits: readonly PromEdit[]) => void;
  /**
   * What a press on a query with several sides would do, by what has been read; null when that isn't enough, or the query
   * has one side, where nothing needs to be said before.
   */
  readonly dry: (key: string, ...edits: readonly PromEdit[]) => PromEdited | null;
}

/** A query with more selectors than this says why a press can't be done only after it. */
const MOST_TRIED = 6;

/** `Browsing.dry` of one text: each press is tried once. */
export function dryRun(b: Omit<Browsing, 'dry' | 'press'>, rate: boolean): Browsing['dry'] {
  const tried = new Map<string, PromEdited | null>();
  return (key, ...edits) => {
    const n = b.reading.selectors.length;
    if (n < 2 || n > MOST_TRIED) return null;
    let done = tried.get(key);
    if (done === undefined) {
      const needs: FactNeed[] = [];
      const facts = factsFor(b.reading, b.scope.facts, b.metrics, needs);
      const r = editProm(b.reading.text, edits, facts, { auto: b.auto, rate });
      done = needs.length > 0 ? null : r;
      tried.set(key, done);
    }
    return done;
  };
}

/** `at` for an edit, left out for all sides. */
export const atOf = (at: number | null): { at?: number } => (at === null ? {} : { at });
