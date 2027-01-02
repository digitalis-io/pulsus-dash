/**
 * How many of a chart's series are shown (VIZ-153, T07-044): the highest 10, 20, 50 or 100 by their average over the whole
 * range, all of them, or the range that they span. One choice for the boards and the PromQL page (`charts/ShownMenu`). Pure.
 */

import type { DataPanelSpec } from '../api/types';
import type { RankStat } from '../data/decode';

/** `all` is the usual on a board, and isn't stored. */
export type Shown = 'top10' | 'top20' | 'top50' | 'top100' | 'all' | 'range';

/** In the order of the menu. */
export const SHOWN: readonly Shown[] = ['top10', 'top20', 'top50', 'top100', 'all', 'range'];

/** What the PromQL page shows of a query with more series, until somebody chooses. */
export const USUAL_ON_PAGE: Shown = 'top50';

/** What the menu says of a panel's series. */
export interface ShownOf {
  /** What shows: what was asked for, where the panel has that. */
  readonly shown: Shown;
  /** How many have a value in the range. */
  readonly n: number;
  /** How many of them are drawn. */
  readonly drawn: number;
  /** There are several queries, each with a top of its own. */
  readonly each: boolean;
  /** By what the highest are the highest; `value`: by what is shown of each. */
  readonly by: RankStat | 'value';
  readonly choices: readonly Shown[];
  /** The most that the chart draws; absent: the limit of charts over time. */
  readonly room?: number;
}

const TOPS = SHOWN.filter((x) => x !== 'range');

/** What can be chosen for a kind of chart; none where a part of the series would be no picture of them. A range is of lines. */
export function choicesOf(kind: string | null): readonly Shown[] {
  switch (kind) {
    case 'line':
      return SHOWN;
    case 'bars':
    case 'barchart':
    case 'bargauge':
    case 'table':
    case 'pie':
      return TOPS;
    default:
      return [];
  }
}

type Vis = DataPanelSpec['vis'];
type Stack = NonNullable<Vis['options']>['stack'];
const stacks = (x: Stack): boolean => x !== undefined && x !== 'none';

/**
 * What can be chosen for a panel, in its head and in the editor alike, and `asked`, or all where that isn't there. Lines that stand on
 * each other have no range: it is offered where neither the panel nor an override stacks any, whether or not that one has a line now.
 */
export function resolveShown(
  { kind, options, fields }: Vis,
  asked: Shown,
): { readonly choices: readonly Shown[]; readonly shown: Shown } {
  const isStacked =
    stacks(options?.stack) ||
    (fields?.overrides?.some(({ set }) => stacks(set.style?.stack)) ?? false);
  // Auto draws lines of whatever has several series.
  const choices = choicesOf(kind === 'auto' ? 'line' : kind).filter(
    (x) => x !== 'range' || !isStacked,
  );
  return { choices, shown: choices.includes(asked) ? asked : 'all' };
}

/** What the PromQL page shows of a query: what was chosen, where the kind asked for has that, else the usual. */
export function shownOnPage(kind: string, chosen: Shown | undefined): Shown {
  // `auto` is lines wherever this matters.
  const all = choicesOf(kind === 'auto' ? 'line' : kind);
  return chosen !== undefined && all.includes(chosen) ? chosen : USUAL_ON_PAGE;
}

/** What a panel can have of its own: all is the usual, and isn't stored. */
export const STORED_SHOWN: readonly Shown[] = SHOWN.filter((x) => x !== 'all');

const COUNTS = { top10: 10, top20: 20, top50: 50, top100: 100 } as const;

/** How many are kept; null: none are left out for it. */
export const mostOf = (s: Shown): number | null =>
  s === 'all' || s === 'range' ? null : COUNTS[s];
