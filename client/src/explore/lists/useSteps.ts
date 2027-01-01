/**
 * A list that the source gives step by step, such as a search through all labels (T07-041): it goes on by itself until there
 * is enough to show, for so many steps and so long, and then only when somebody asks. What is found shows as it comes.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ListView } from './useList';

const STEPS = 5;
const LONGEST_MS = 10_000;

export interface Steps {
  /** It goes on by itself. */
  readonly isGoing: boolean;
  /** As far again. */
  readonly further: () => void;
}

/** `about`: another question begins anew. */
export function useSteps(
  v: Pick<ListView<unknown>, 'pages' | 'rows' | 'state' | 'hasMore' | 'isAnswered' | 'more'>,
  about: string,
  enough: number,
): Steps {
  const { hasMore, more } = v;
  const steps = v.pages.length;
  const begin = { about, until: STEPS, rows: enough, isLate: false };
  const [turn, setTurn] = useState(begin);
  const now = turn.about === about ? turn : begin;
  if (turn.about !== about) setTurn(begin);
  const isGoing =
    hasMore && v.state !== 'failed' && !now.isLate && steps < now.until && v.rows.length < now.rows;
  useEffect(() => {
    if (isGoing) more();
  }, [isGoing, more, steps]);
  const { until } = now;
  useEffect(() => {
    const t = setTimeout(() => {
      setTurn((old) => (old.about === about ? { ...old, isLate: true } : old));
    }, LONGEST_MS);
    return () => {
      clearTimeout(t);
    };
  }, [about, until]);
  const shown = v.rows.length;
  const further = useCallback(() => {
    setTurn({ about, until: steps + STEPS, rows: shown + enough, isLate: false });
  }, [about, steps, shown, enough]);
  return { isGoing, further };
}
