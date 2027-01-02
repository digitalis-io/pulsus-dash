/**
 * How the answer of an Explore run is cut to its highest series (T07-043). The server cuts, as only it reads all of a range at
 * once, and says so. An answer that it gave whole is small enough to be held: from then on it is read through the range store,
 * part by part, as a board's is, and cut here should it have grown. Pure.
 */
import { isApiError, type TopRequest } from '../api/types';
import { mayRank } from '../boards/rank';
import type { PlannedQuery, RankStat } from '../data/decode';
import { isHistogram } from '../vis/histogram';
import { ranked } from '../vis/highest';
import type { RunOutcome } from './useExploreRun';

/** The most series that a part of a range is read with: of more no part is held, and the server cuts. */
export const MOST_HELD = 1000;

/** What an answer, or an error, says of a source that doesn't give all series. */
export type Many = NonNullable<TopRequest['many']>;

/** A choice of the source is good until the range has moved on by this part of it: until then no line comes or goes. */
const GOOD_FOR = 1 / 4;

/** What is repeated to such a source for the next answer over `range`, null: for the same lines at any time; undefined: it gave all. */
export function manyOf(
  { top, rank }: Pick<PlannedQuery, 'top' | 'rank'>,
  range: { readonly fromMs: number; readonly toMs: number } | null,
): Many | undefined {
  // What a top of the text is of couldn't be read whole.
  if (rank?.applied === false && rank.reason === 'too_many') return { series: rank.series ?? 0 };
  if (top?.partial !== true) return undefined;
  const { series, asOfMs } = top;
  if (asOfMs === undefined) return { series, eachMoment: true };
  const isGood =
    range === null || Math.abs(range.toMs - asOfMs) <= (range.toMs - range.fromMs) * GOOD_FOR;
  return isGood ? { series, asOfMs } : { series };
}

/** The same of an error: the source was found out, and then had no answer of its own. */
export function manyInError(e: unknown): Many | undefined {
  const many = isApiError(e) ? e.detail.hint?.['many'] : undefined;
  const series =
    typeof many === 'object' && many !== null ? (many as { series?: unknown }).series : undefined;
  return typeof series === 'number' ? { series } : undefined;
}

export interface Cut {
  /** The most series of an answer; null: it isn't cut. */
  readonly most: number | null;
  readonly by: RankStat;
  /** A histogram is drawn as one picture of all its buckets. */
  readonly buckets: boolean;
}

/** Whether a cut answer has all that a smaller cut would: those of one choice over the range, by the same statistic. */
export const canNarrow = ({ text, planned: { top } }: RunOutcome, { most, by }: Cut): boolean =>
  most !== null &&
  top !== undefined &&
  top.by === by &&
  top.k >= most &&
  !(top.partial && top.asOfMs === undefined) &&
  !mayRank(text);

/** `o` with its highest series, as the server would have cut it; the same one when nothing is to be cut. */
export function cutHeld(o: RunOutcome, cut: Cut): RunOutcome {
  const { most, by, buckets } = cut;
  const { result: r, planned } = o;
  if (most === null || r.kind !== 'series' || r.series.length <= most) return o;
  if (planned.top !== undefined && !canNarrow(o, cut)) return o;
  // A top that is chosen for each moment has more in all, and an average over moments at which one wasn't there means nothing.
  if (mayRank(o.text) || (buckets && planned.histogram && isHistogram(r.series))) return o;
  const kept = new Set(
    ranked(r.series, by)
      .slice(0, most)
      .map((x) => x.s),
  );
  return {
    ...o,
    planned: {
      ...planned,
      top: { by, series: r.series.length, partial: false, ...planned.top, k: most },
    },
    result: { ...r, series: r.series.filter((s) => kept.has(s)) },
  };
}
