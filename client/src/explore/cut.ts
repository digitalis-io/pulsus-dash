/**
 * How the answer of an Explore run is cut to its highest series (T07-043). The server cuts, as only it reads all of a range at
 * once, and says so. An answer that it gave whole is small enough to be held: from then on it is read through the range store,
 * part by part, as a board's is, and cut here should it have grown. Pure.
 */
import { isApiError, type TopRequest } from '../api/types';
import { mayRank } from '../boards/rank';
import type { PlannedQuery, RankStat } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { isHistogram } from '../vis/histogram';
import { compensatedMean } from '../vis/mean';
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

/** The server's statistic of a series (`SelectTop`): a moment without a number doesn't count, an infinity does. */
export function statOf(s: SeriesFrame, by: RankStat): number {
  const values = s.values.filter((v) => !Number.isNaN(v));
  if (values.length === 0) return NaN;
  switch (by) {
    case 'last':
      return values.at(-1) ?? NaN;
    case 'max':
      return values.reduce((a, b) => Math.max(a, b), -Infinity);
    case 'mean':
      return compensatedMean(values, false);
    case 'p95': {
      const sorted = values.toSorted();
      const at = 0.95 * (sorted.length - 1);
      const [low, high] = [sorted[Math.floor(at)] ?? NaN, sorted[Math.ceil(at)] ?? NaN];
      const w = at - Math.floor(at);
      return w === 0 ? low : low * (1 - w) + high * w;
    }
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** As the server orders two series of one value: by name and value of each label in turn. */
function byLabels(a: SeriesFrame, b: SeriesFrame): number {
  const [x, y] = [a, b].map((s) => Object.entries(s.labels).sort(([p], [q]) => compare(p, q))) as [
    [string, string][],
    [string, string][],
  ];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const [name, value] = x[i] ?? ['', ''];
    const [other, its] = y[i] ?? ['', ''];
    const c = compare(name, other) || compare(value, its);
    if (c !== 0) return c;
  }
  return x.length - y.length;
}

export interface Cut {
  /** The most series of an answer; null: it isn't cut. */
  readonly most: number | null;
  readonly by: RankStat;
  /** A histogram is drawn as one picture of all its buckets. */
  readonly buckets: boolean;
}

/** `o` with its highest series, as the server would have cut it; the same one when nothing is to be cut. */
export function cutHeld(o: RunOutcome, { most, by, buckets }: Cut): RunOutcome {
  const { result: r, planned } = o;
  if (most === null || planned.top !== undefined || r.kind !== 'series' || r.series.length <= most)
    return o;
  // A top that is chosen for each moment has more in all, and an average over moments at which one wasn't there means nothing.
  if (mayRank(o.text) || (buckets && planned.histogram && isHistogram(r.series))) return o;
  const ranked = r.series.map((s) => ({ s, stat: statOf(s, by) }));
  ranked.sort(
    (a, b) =>
      Number(Number.isNaN(a.stat)) - Number(Number.isNaN(b.stat)) ||
      (a.stat === b.stat || Number.isNaN(a.stat) ? 0 : b.stat > a.stat ? 1 : -1) ||
      byLabels(a.s, b.s),
  );
  const kept = new Set(ranked.slice(0, most).map((x) => x.s));
  return {
    ...o,
    planned: { ...planned, top: { k: most, by, series: r.series.length, partial: false } },
    result: { ...r, series: r.series.filter((s) => kept.has(s)) },
  };
}
