/**
 * What needs a look (T23-047): one rule for the page that finds traces and for the map of calls. Failures count as they are,
 * however it was the day before: what is down for two days isn't well on the second. How long it takes is compared with the day before.
 */

/** Fewer calls say little, now as the day before. */
export const LEAST = 100;
const FAILED = 0.05;
const SLOWER = 1.5;
/** From 1.0 to 1.6 ms is no more than how clocks and machines differ, ns; `MUCH` times as long says something all the same. */
const LONGER = 5e6;
const MUCH = 3;

export interface Tally {
  readonly count: number;
  /** 0 to 1. */
  readonly failed: number;
  readonly p95: number | null;
}

export interface Need {
  readonly why: 'failed' | 'slow' | null;
  /** It fails as much, but there were too few calls to say that it needs a look. */
  readonly few: boolean;
  /** How many times the usual the 95th percentile is; null where nobody can say. */
  readonly times: number | null;
  /** So much longer that it says something. */
  readonly isSlow: boolean;
  /** About as long as the day before; neither this nor slow: longer, but by next to nothing. */
  readonly isUsual: boolean;
}

export const isOften = (failed: number): boolean => failed > FAILED;

/** `usual`: the same length of time a day before; null where it isn't known, or there was none. */
export function needOf(now: Tally, usual: Tally | null): Need {
  const enough = now.count >= LEAST;
  const was = (usual?.count ?? 0) >= LEAST ? (usual?.p95 ?? 0) : 0;
  const times = enough && now.p95 !== null && was > 0 ? now.p95 / was : null;
  const isSlow =
    times !== null && times > SLOWER && (times >= MUCH || (now.p95 ?? 0) - was >= LONGER);
  const fails = isOften(now.failed);
  return {
    why: enough && fails ? 'failed' : isSlow ? 'slow' : null,
    few: !enough && fails,
    times,
    isSlow,
    isUsual: times !== null && times <= SLOWER,
  };
}
