/**
 * What an edit of a PromQL text must know of the data (T09 §4.9). The page fills it from the reads of its lists. `null` is
 * always "not read": where the answer decides what is written, the edit is refused then, never guessed.
 */
import type { Selector } from './read';

export type MetricKind = 'counter' | 'gauge' | 'histogram' | 'summary' | 'unknown';

/** How many values of a label two selectors have in common, and each has at all. */
export interface Shared {
  readonly both: number;
  readonly left: number;
  readonly right: number;
}

/** Selectors are named by their place in the text, metrics as the text names them (`x_bucket`). */
export interface Facts {
  typeOf(metric: string): MetricKind;
  seriesOf(metric: string): number | null;
  labelsOf(metric: string): readonly string[] | null;
  /** The series with this value, under the selector's matchers of other labels. */
  seriesWith(at: number, label: string, value: string): number | null;
  /** All series under the selector's matchers of other labels. */
  seriesUnder(at: number, label: string): number | null;
  /** The values of a label on two selectors. */
  shared(label: string, left: number, right: number): Shared | null;
  /** Whether each series of selector `many` finds one value at most of the label on its partners in `one`. */
  oneValue(label: string, many: number, one: number): boolean | null;
}

/** What a metric is to an edit: `bucket` is `x_bucket` of a histogram, `histogram` its base name. */
export type Drawn = 'counter' | 'gauge' | 'bucket' | 'histogram' | 'unknown';

/** The base name of one part of a histogram. */
export const baseOf = (metric: string): string => metric.replace(/_(?:bucket|sum|count)$/, '');

export function drawnAs(metric: string | null, facts: Facts): Drawn {
  if (metric === null) return 'unknown';
  const type = facts.typeOf(metric);
  if (type === 'histogram') {
    if (metric.endsWith('_bucket')) return 'bucket';
    return /_(?:sum|count)$/.test(metric) ? 'counter' : 'histogram';
  }
  // A summary is read as a gauge, but its count and sum only go up.
  if (type === 'summary') return /_(?:sum|count)$/.test(metric) ? 'counter' : 'gauge';
  return type;
}

/** Whether the metric of a selector has a label; null when it isn't known. */
export function hasLabel(s: Selector, label: string, facts: Facts): boolean | null {
  if (s.metric === null) return null;
  const labels = facts.labelsOf(s.metric);
  return labels === null ? null : labels.includes(label);
}
