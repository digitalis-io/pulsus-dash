/**
 * How the answer of an Explore run is cut to its highest series (T07-043). The highest of a range are known only with all of
 * it, so an answer that may have too many is asked for whole, in one request. One that had few for a time as long is read
 * through the range store, part by part, as a board's is; that changes only when something else is asked.
 */
import { useState } from 'react';
import type { RankStat } from '../data/decode';
import type { RunOutcome } from './useExploreRun';

/** By what it is cut; `store`: it is known to have few series. */
export type Cut = RankStat | 'store';

/** What was answered last: `of` is the question without its times, `run` the one with them. */
export interface Answered {
  readonly of: string;
  readonly run: string;
  readonly outcome: RunOutcome;
}

export interface CutInput {
  /** The most series of an answer; null: it isn't cut. */
  readonly most: number | null;
  readonly by: RankStat;
  readonly of: string;
  readonly run: string;
  readonly last: Answered | null;
  /** How many series the store holds of it: null, not all of it; undefined: it can't be read through the store. */
  readonly held: () => number | null | undefined;
}

const isCut = ({ planned, result: r }: RunOutcome, most: number): boolean =>
  planned.top !== undefined || (r.kind === 'series' && r.series.length > most);

export function useCut({ most, by, of, run, last, held }: CutInput): Cut {
  const [mode, setMode] = useState<{ readonly run: string; readonly cut: Cut }>({
    run: '',
    cut: by,
  });
  const decide = (): Cut => {
    if (most === null) return 'store';
    const mine = last?.of === of ? last : null;
    const wasCut = mine !== null && isCut(mine.outcome, most);
    if (mode.run === run) {
      const isNow = mine?.run === run;
      if (mode.cut === 'store') return isNow && wasCut ? by : 'store';
      // Of a whole answer nothing is cut, whatever by.
      return isNow && !wasCut ? mode.cut : by;
    }
    const n = held();
    if (n === undefined) return by;
    if (mine !== null) return wasCut ? by : 'store';
    return n !== null && n <= most ? 'store' : by;
  };
  const cut = decide();
  if (mode.run !== run || mode.cut !== cut) setMode({ run, cut });
  return cut;
}
