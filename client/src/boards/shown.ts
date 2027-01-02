/**
 * How many of a chart's series are shown (VIZ-153, T07-044): the highest 10, 20, 50 or 100 by their average over the whole
 * range, all of them, or the range that they span. One choice for the boards and the PromQL page (`charts/ShownMenu`). Pure.
 */

/** `all` is the usual on a board, and isn't stored. */
export type Shown = 'top10' | 'top20' | 'top50' | 'top100' | 'all' | 'range';

/** In the order of the menu. */
export const SHOWN: readonly Shown[] = ['top10', 'top20', 'top50', 'top100', 'all', 'range'];

/** What the PromQL page shows of a query with more series, until somebody chooses. */
export const USUAL_ON_PAGE: Shown = 'top50';

/** The kinds of chart, on the PromQL page, that the choice is for; the others have the usual number of a page. */
export const choosesShown = (kind: string | null): boolean => kind === 'line' || kind === 'bars';

const COUNTS = { top10: 10, top20: 20, top50: 50, top100: 100 } as const;

/** How many are kept; null: none are left out for it. */
export const mostOf = (s: Shown): number | null =>
  s === 'all' || s === 'range' ? null : COUNTS[s];
