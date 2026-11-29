/**
 * A histogram panel's run (T21-016, ADR-0043): its series go to the panel's worker through
 * `runHistogram`, one run per input change; a newer run, an unmount or a new input aborts the older
 * one (its late answer is dropped), and the last result stays shown until the next one lands. Each
 * mounted chart has its own worker slot (`slot`), so a panel's body and its full screen never
 * supersede each other's runs. `seq` counts the frames this mount has shown: the bin ids and the
 * member resolver read it (T25-011).
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { Completeness } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import type { HistogramOptions, HistogramResult } from '../vis/transforms/histogram';
import { disposeHistogram, runHistogram } from '../vis/transforms/histogramClient';

export interface HistogramRun {
  /** The last result; null before the first. */
  readonly result: HistogramResult | null;
  /** Bumped by each result shown. */
  readonly seq: number;
  /** No result has landed yet. */
  readonly pending: boolean;
  /** The last run failed (the worker threw or could not start); null otherwise. */
  readonly error: string | null;
}

const INITIAL: HistogramRun = { result: null, seq: 0, pending: true, error: null };

export function useHistogramRun(
  panelId: string,
  series: readonly SeriesFrame[],
  source: 'instant' | 'range',
  o: HistogramOptions,
  q: Completeness,
): HistogramRun {
  const own = useId();
  const slot = `${panelId}#${own}`;
  const [run, setRun] = useState<HistogramRun>(INITIAL);
  const runId = useRef(0);
  // The options by value: a re-render with an equal object is no new run.
  const key = JSON.stringify(o);
  useEffect(() => {
    const id = ++runId.current;
    const ac = new AbortController();
    const opts = JSON.parse(key) as HistogramOptions;
    runHistogram(slot, id, series, source, opts, q, ac.signal).then(
      (result) => {
        if (ac.signal.aborted || id !== runId.current) return;
        setRun((r) => ({ result, seq: r.seq + 1, pending: false, error: null }));
      },
      (e: unknown) => {
        if (ac.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
        setRun((r) => ({
          ...r,
          pending: false,
          error: e instanceof Error ? e.message : String(e),
        }));
      },
    );
    return () => {
      ac.abort();
    };
  }, [slot, series, source, key, q]);
  useEffect(
    () => () => {
      disposeHistogram(slot);
    },
    [slot],
  );
  return run;
}
