/**
 * The refresh follow's rule: the window a Context resolves moved forward at the same width while
 * its `from` and `to` expressions stayed the same (the clock anchor moved under a relative range:
 * an auto-refresh tick or Refresh now). Charts glide to it once its data is in (`TimeMotion`
 * `follow`), and the loading shimmer stays off while it loads over a shown answer. Any other change
 * (a new range, a step, a zoom, a commit) is the range morph.
 */
import { useState } from 'react';
import type { TimeWindow } from '../engine/api';
import { useTimeContext } from './useTimeContext';

/** A resolved window with the expressions it was resolved from. */
export interface ResolvedWindow extends TimeWindow {
  readonly from: string;
  readonly to: string;
}

export function windowMotion(
  prev: ResolvedWindow | null,
  next: ResolvedWindow,
): 'follow' | 'morph' {
  if (prev === null || prev.from !== next.from || prev.to !== next.to) return 'morph';
  const width = prev.toMs - prev.fromMs;
  const shift = next.toMs - prev.toMs;
  const same = next.toMs - next.fromMs === width;
  return same && shift > 0 && shift <= width ? 'follow' : 'morph';
}

const same = (a: ResolvedWindow, b: ResolvedWindow): boolean =>
  a.from === b.from && a.to === b.to && a.fromMs === b.fromMs && a.toMs === b.toMs;

/** True when the last change of the Context's window was a follow (false before any change). */
export function useFollowing(): boolean {
  const { search, window: w } = useTimeContext();
  const win: ResolvedWindow = { from: search.from, to: search.to, fromMs: w.fromMs, toMs: w.toMs };
  const [last, setLast] = useState<{ win: ResolvedWindow; follow: boolean }>({
    win,
    follow: false,
  });
  // Adjusted while rendering (not in an effect), so the render of the change already knows.
  if (!same(last.win, win)) {
    const follow = windowMotion(last.win, win) === 'follow';
    setLast({ win, follow });
    return follow;
  }
  return last.follow;
}
