/**
 * How many of a chart's series are shown (VIZ-153, T07-044): the highest 10, 20, 50 or 100 by their average over the whole
 * range, all of them, or the range that they span. One choice for the boards and the PromQL page (`charts/ShownMenu`). Pure.
 */

import type { RankStat } from '../data/decode';

/** `all` is the usual on a board, and isn't stored. */
export type Shown = 'top10' | 'top20' | 'top50' | 'top100' | 'all' | 'range';

/** In the order of the menu. */
export const SHOWN: readonly Shown[] = ['top10', 'top20', 'top50', 'top100', 'all', 'range'];

/** What the PromQL page shows of a query with more series, until somebody chooses. */
export const USUAL_ON_PAGE: Shown = 'top50';

/** What the menu says of a panel's series. */
export interface ShownOf {
  /** How many have a value in the range. */
  readonly n: number;
  /** How many of them are drawn. */
  readonly drawn: number;
  /** There are several queries, each with a top of its own. */
  readonly each: boolean;
  /** By what the highest are the highest; `value`: by what is shown of each. */
  readonly by: RankStat | 'value';
  readonly choices: readonly Shown[];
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
