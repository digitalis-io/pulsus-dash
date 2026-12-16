/**
 * The dedupe scan (T26-022; #372, #373): a `DedupeIndex` for the pager and the mode over the stage
 * before it (the held rows, Filter lines' matches, or the context rows around them), stepped as the line filter is: in the layout effect,
 * then in `setTimeout` tasks of at most `SLICE_MS` and `STEP_ROWS` rows, publishing at most every
 * `PUBLISH_MS` (the first slice and the end at once). A page appended, re-fetched or evicted, or a
 * published filter step, steps it again; another mode, pager or input stage starts a new index.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import {
  DedupeIndex,
  heldSequence,
  matchSequence,
  type DedupeMode,
  type ShownSequence,
} from './dedupe';
import type { LogPager, LogPagerState } from './logPager';
import { PUBLISH_MS, SLICE_MS, STEP_ROWS, type LineFilterView } from './useLineFilter';

export interface DedupeView {
  readonly index: DedupeIndex;
  /** `index.version` when published: a new view per change. */
  readonly version: number;
  /** The groups: each group's first row, with the lines it represents. */
  readonly seq: ShownSequence;
  /** Input lines folded away. */
  readonly hidden: number;
  /** The scan has reached every row of its input. */
  readonly complete: boolean;
  /** The input's `source` the groups were made over. */
  readonly source: object;
}

/**
 * The groups of `mode` over the held rows, over `filter`'s matches while `filtering`, or over
 * `context` when given (T26-023); null while dedupe is off or the filter's first slice is not
 * published yet.
 */
export function useDedupe(
  pager: LogPager,
  state: LogPagerState,
  mode: DedupeMode,
  filtering: boolean,
  filter: LineFilterView | null,
  context: ShownSequence | null = null,
): DedupeView | null {
  const [view, setView] = useState<DedupeView | null>(null);
  const last = useRef<{ pager: LogPager; index: DedupeIndex } | null>(null);

  useLayoutEffect(() => {
    if (mode === 'off' || (filtering && filter === null)) {
      if (mode === 'off') last.current = null;
      return undefined;
    }
    const prev = last.current;
    const index =
      prev !== null && prev.pager === pager && prev.index.mode === mode
        ? prev.index
        : new DedupeIndex(mode);
    last.current = { pager, index };
    const input = (): ShownSequence =>
      context !== null
        ? context
        : filtering && filter !== null
          ? matchSequence(filter.index.ords, filter.index.ords.length)
          : heldSequence(pager.buffer);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let published = -Infinity;
    const run = (): void => {
      timer = null;
      const now = performance.now();
      const until = now + SLICE_MS;
      const seq = input();
      const source = seq.source;
      let done = index.step(pager.buffer, seq, STEP_ROWS);
      while (!done && performance.now() < until) done = index.step(pager.buffer, seq, STEP_ROWS);
      if (!done && now - published < PUBLISH_MS) {
        timer = setTimeout(run, 0);
        return;
      }
      published = now;
      setView((v) =>
        v !== null && v.index === index && v.version === index.version && v.source === source
          ? v
          : {
              index,
              version: index.version,
              seq: index.view(),
              hidden: index.hidden,
              complete: done,
              source,
            },
      );
      if (!done) timer = setTimeout(run, 0);
    };
    run();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [pager, state, mode, filtering, filter, context]);

  // Until the first slice for this mode and this input is published, nothing is shown: groups
  // of another input (the filter just cleared, context turned on) would place the list's anchor
  // on rows that are about to change.
  const source =
    context !== null
      ? context.source
      : filtering && filter !== null
        ? filter.index.ords
        : pager.buffer;
  return mode === 'off' || view === null || view.index.mode !== mode || view.source !== source
    ? null
    : view;
}
