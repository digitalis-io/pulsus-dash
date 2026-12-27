/**
 * A refresh of a log query is a new pager, without a first page for a while. After an answer
 * with nothing in it (#888) the older pager is shown until the new one has answered, so "No data"
 * doesn't give way to "Loading" and back. Only for the same `question` (`data/answered.ts`).
 */
import { useState } from 'react';
import type { LogPager, LogPagerState } from './logPager';

/** The whole answer is in and has no line, or no series with a value (`noDataOf`'s rule for a line). */
export function nothingIn(s: LogPagerState | null): boolean {
  if (s?.phase === 'streams') return s.atEnd && s.total === 0;
  return (
    s?.phase === 'series' &&
    s.series !== null &&
    !s.series.series.some((x) => x.values.some(Number.isFinite))
  );
}

interface Shown {
  readonly pager: LogPager | null;
  readonly state: LogPagerState | null;
}

export function useKeptEmpty(
  pager: LogPager | null,
  state: LogPagerState | null,
  /** Null: nothing is asked. */
  question: string | null,
): Shown {
  const [kept, setKept] = useState<(Shown & { readonly question: string }) | null>(null);
  const out = state === null || state.phase === 'pending';
  if (!out && question !== null && nothingIn(state)) {
    if (kept?.state !== state || kept.question !== question) setKept({ pager, state, question });
  } else if (!out && kept !== null) setKept(null);
  return out && kept !== null && kept.question === question ? kept : { pager, state };
}
