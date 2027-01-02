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
import { otherNamed, otherOf, rangeNamed, rangeOf } from '../vis/madeUp';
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
  const { series, asOfMs, rest } = top;
  // It was worked out of all of them: nothing was chosen.
  if (rest === 'range') return { series };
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
  /** The highest, the average and the lowest of all series at each time, in place of any of them (T07-044). */
  readonly range?: boolean;
}

/** Whether a cut answer has all that a smaller cut would: those of one choice over the range, by the same statistic. */
export const canNarrow = (
  { text, planned: { top } }: RunOutcome,
  { most, by, range = false }: Cut,
): boolean =>
  most !== null &&
  !range &&
  top !== undefined &&
  top.rest !== 'range' &&
  top.by === by &&
  top.k >= most &&
  !(top.partial && top.asOfMs === undefined) &&
  !mayRank(text);

/** What the server worked out of the series that it left out, told apart from those that there are, and with its name. */
export function restApart(o: RunOutcome): RunOutcome {
  const { result: r, planned } = o;
  const { top } = planned;
  if (r.kind !== 'series' || top?.rest === undefined) return o;
  if (top.rest === 'range') return { ...o, result: { ...r, series: rangeNamed(r.series) } };
  const last = r.series.at(-1);
  if (last === undefined) return o;
  const series = r.series.slice(0, -1);
  return {
    ...o,
    result: { ...r, series },
    other: otherNamed(last, top.series - series.length),
  };
}

/** `o` with its highest series, as the server would have cut it, or their range; the same one when nothing is to be cut. */
export function cutHeld(o: RunOutcome, cut: Cut): RunOutcome {
  const { most, by, buckets, range = false } = cut;
  const { result: r, planned } = o;
  const was = planned.top;
  if (most === null || r.kind !== 'series') return o;
  const all = r.series.length;
  if (range) {
    // An answer without series is "No data", and so is its range.
    if (was !== undefined || all === 0) return o;
    const top = { k: most, by, series: all, partial: false, rest: 'range' } as const;
    return {
      ...o,
      planned: { ...planned, top },
      result: { ...r, series: rangeOf(r.series) },
    };
  }
  if (all <= most || (was !== undefined && !canNarrow(o, cut))) return o;
  // A top that is chosen for each moment has more in all, and an average over moments at which one wasn't there means nothing.
  if (mayRank(o.text) || (buckets && planned.histogram && isHistogram(r.series))) return o;
  const kept = new Set(
    ranked(r.series, by)
      .slice(0, most)
      .map((x) => x.s),
  );
  const left = r.series.filter((s) => !kept.has(s));
  const n = was?.series ?? all;
  // Of a source that doesn't give all, or of a server that said nothing of the others, nobody knows the sum.
  const other =
    was === undefined || o.other !== undefined
      ? { other: otherOf([...left, ...(o.other === undefined ? [] : [o.other])], n - most) }
      : {};
  return {
    ...o,
    ...other,
    planned: { ...planned, top: { by, series: n, partial: false, ...was, k: most } },
    result: { ...r, series: r.series.filter((s) => kept.has(s)) },
  };
}

const withOthers = new WeakMap<RunOutcome, RunOutcome>();

/** `o` with what the series left out add up to as one more, for a chart whose parts stand on each other. */
export function withOther(o: RunOutcome): RunOutcome {
  const { result: r, other } = o;
  if (other === undefined || r.kind !== 'series') return o;
  let out = withOthers.get(o);
  if (out === undefined) {
    out = { ...o, result: { ...r, series: [...r.series, other] } };
    withOthers.set(o, out);
  }
  return out;
}
