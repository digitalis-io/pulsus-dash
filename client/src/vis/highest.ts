/**
 * The highest of an answer's series over its whole range, as the server ranks them (T07-032, T07-043; `SelectTop`), for what the
 * browser cuts itself: a board's panel, and a page's answer that is held here. Pure.
 */
import type { RankStat } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { compensatedMean } from './mean';

/** The server's statistic of a series: a moment without a number doesn't count, an infinity does. */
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

/** A series with its place in the order. */
export interface Ranked {
  readonly s: SeriesFrame;
  /** NaN: it has no value, and stands last. */
  readonly stat: number;
}

/** Whether `s` has a value at any time. */
export const hasValue = (s: SeriesFrame): boolean => s.values.some((v) => !Number.isNaN(v));

/** All of `series`, the highest first. `by`: a statistic of the server, or what is shown of a series. */
export function ranked(
  series: readonly SeriesFrame[],
  by: RankStat | ((s: SeriesFrame) => number),
): readonly Ranked[] {
  const of = typeof by === 'function' ? by : (s: SeriesFrame) => statOf(s, by);
  return series
    .map((s) => ({ s, stat: of(s) }))
    .sort(
      (a, b) =>
        Number(Number.isNaN(a.stat)) - Number(Number.isNaN(b.stat)) ||
        (a.stat === b.stat || Number.isNaN(a.stat) ? 0 : b.stat > a.stat ? 1 : -1) ||
        byLabels(a.s, b.s),
    );
}
