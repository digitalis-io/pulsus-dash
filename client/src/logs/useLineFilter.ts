/**
 * The line filter's scan (#288): a `LineFilterIndex` for the pager and the text, stepped in slices
 * of at most `SLICE_MS` per task so typing and scrolling stay responsive over 10⁶ held lines
 * (PRF-020). Each pager change (a page appended, re-fetched or evicted) steps it again; a narrower
 * text refines the previous matches. The empty text is no filter (null).
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { LineFilterIndex, lineMatcher } from './lineFilter';
import type { LogPager, LogPagerState } from './logPager';

/** Rows per step; steps repeat until `SLICE_MS` has passed. */
export const STEP_ROWS = 4096;
/** At most this many ms of scanning per task. */
export const SLICE_MS = 4;
/** While the scan runs, its progress renders at most this often (the first slice and the end at once). */
export const PUBLISH_MS = 100;

export interface LineFilterView {
  readonly index: LineFilterIndex;
  /** `index.version` when published: a new view per change. */
  readonly version: number;
  /** Rows held when published (the count's "of"). */
  readonly held: number;
}

export function useLineFilter(
  pager: LogPager,
  state: LogPagerState,
  text: string,
): LineFilterView | null {
  const [view, setView] = useState<LineFilterView | null>(null);
  const last = useRef<{ pager: LogPager; index: LineFilterIndex } | null>(null);

  // A layout effect: the first slice's matches are painted with the keystroke that asked for them.
  useLayoutEffect(() => {
    const matcher = lineMatcher(text);
    if (matcher === null) {
      // No filter: the hook returns null; the last view is dropped with the next text.
      last.current = null;
      return undefined;
    }
    const prev = last.current;
    const index =
      prev === null || prev.pager !== pager
        ? new LineFilterIndex(matcher)
        : prev.index.matcher.text === text
          ? prev.index
          : LineFilterIndex.refine(prev.index, matcher, pager.buffer);
    last.current = { pager, index };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let published = -Infinity;
    const run = (): void => {
      timer = null;
      const now = performance.now();
      const until = now + SLICE_MS;
      let done = index.step(pager.buffer, STEP_ROWS);
      while (!done && performance.now() < until) done = index.step(pager.buffer, STEP_ROWS);
      if (!done && now - published < PUBLISH_MS) {
        timer = setTimeout(run, 0);
        return;
      }
      published = now;
      const held = pager.buffer.length;
      setView((v) =>
        v !== null && v.index === index && v.version === index.version && v.held === held
          ? v
          : { index, version: index.version, held },
      );
      if (!done) timer = setTimeout(run, 0);
    };
    run();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [pager, state, text]);

  // Until the new text's first slice is published, the previous matches stay shown.
  return text === '' ? null : view;
}
