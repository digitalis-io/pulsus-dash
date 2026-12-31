/**
 * The runs of the page's queries (SRF-030), each its own request with its own answer, error and cancellation, and the reads of
 * an earlier time beside them. One that fails leaves the others.
 */
import { useQueries } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import type { SeriesFrame } from '../../data/frames';
import type { PromQuery } from '../../state/promParams';
import type { PanelUnits } from '../../vis/units';
import {
  useExploreRun,
  type ExploreRun,
  type RunInput,
  type RunInputs,
  type RunOutcome,
} from '../useExploreRun';
import { keyOf, mergeAnswers, type Answer, type Merged } from './several';

export interface SeveralInput extends Omit<RunInput, 'q' | 'inputs'> {
  readonly queries: readonly PromQuery[];
  /** Whether each runs: it has a metric, or somebody asked for it. */
  readonly runs: readonly boolean[];
  readonly inputs: Omit<RunInputs, 'rate'>;
}

/** Every query's run, in their order. There is one at least, if only a blank one. */
export type Runs = readonly [ExploreRun, ...ExploreRun[]];

export function useRuns({ queries, runs, inputs, ...common }: SeveralInput): Runs {
  const { lang, degraded, stepMs, bars = false } = inputs;
  const [rated, raw] = useMemo((): readonly [RunInputs, RunInputs] => {
    const all = { lang, degraded, stepMs, bars };
    return [
      { ...all, rate: true },
      { ...all, rate: false },
    ];
  }, [lang, degraded, stepMs, bars]);
  const of = (i: number): RunInput => ({
    ...common,
    q: runs[i] === true ? (queries[i]?.text ?? '') : '',
    inputs: queries[i]?.raw === true ? raw : rated,
  });
  // As many as there can be: one without a text asks for nothing.
  const a = useExploreRun(of(0));
  const b = useExploreRun(of(1));
  const c = useExploreRun(of(2));
  const d = useExploreRun(of(3));
  const e = useExploreRun(of(4));
  const f = useExploreRun(of(5));
  const n = queries.length;
  return useMemo((): Runs => [a, ...[b, c, d, e, f].slice(0, n - 1)], [a, b, c, d, e, f, n]);
}

/**
 * What a query shows among others: its last answer while the next one is out, but not that of another text once its own has
 * failed.
 */
export const answerOf = (run: ExploreRun, text: string): RunOutcome | null =>
  run.error !== null && run.shown?.text !== text ? null : run.shown;

/** Something has been chosen or typed for it. */
export const isFilled = (q: PromQuery): boolean => q.text.trim() !== '';
/** The chart is of more than one, those that are hidden included: its lines have letters, and nothing moves when one is hidden. */
export const isOfSeveral = (queries: readonly PromQuery[]): boolean =>
  queries.filter(isFilled).length > 1;

/** The lines of all of them, once at least one has answered; null for a query alone. */
export function useMerged(
  queries: readonly PromQuery[],
  runs: readonly ExploreRun[],
  units: readonly PanelUnits[],
): Merged | null {
  // What a query showed before it was hidden, for its colours.
  const [seen, setSeen] = useState<ReadonlyMap<string, RunOutcome>>(new Map());
  const now = new Map(
    queries.flatMap((q, i) => {
      const shown = q.hidden ? seen.get(q.letter) : runs[i]?.shown;
      return shown == null ? [] : [[q.letter, shown] as const];
    }),
  );
  if (now.size !== seen.size || [...now].some(([l, o]) => seen.get(l) !== o)) setSeen(now);
  return useMemo(() => {
    if (!isOfSeveral(queries)) return null;
    return mergeAnswers(
      queries.flatMap((q, at): Answer[] => {
        const [run, unit] = [runs[at], units[at]];
        const shown = run === undefined || q.hidden ? null : answerOf(run, q.text);
        if (shown === null || unit === undefined) return [];
        const { text, result } = shown;
        return [{ at, letter: q.letter, text, result, units: unit }];
      }),
      queries.flatMap((q) => {
        const before = q.hidden ? seen.get(q.letter) : undefined;
        return before === undefined ? [] : [{ letter: q.letter, result: before.result }];
      }),
    );
  }, [queries, runs, units, seen]);
}

/** The query that the chart is about where it needs one: that in hand, or the only one that has a text. */
export function mainOf(queries: readonly PromQuery[], hand: number): number {
  const mine = queries[hand];
  if (mine !== undefined && isFilled(mine)) return hand;
  return Math.max(0, queries.findIndex(isFilled));
}

/** The run of the whole chart: that of the only query, or what all of them come to. `main`: `mainOf`. */
export function useWhole(
  queries: readonly PromQuery[],
  runs: Runs,
  merged: Merged | null,
  main: number,
): ExploreRun {
  const rerun = useCallback(() => {
    for (const r of runs) if (r.kind !== null) r.rerun();
  }, [runs]);
  return useMemo(() => {
    if (!isOfSeveral(queries)) return runs[main] ?? runs[0];
    const live = runs.filter((r) => r.kind !== null);
    const mine = runs[main];
    const text = queries[main]?.text ?? '';
    const shown = live.flatMap((r) => r.shown ?? []);
    const about = mine?.shown ?? shown[0];
    // Another text's lines are among them still.
    const isOld = queries.some((q, i) => {
      const s = runs[i];
      return (
        s?.kind !== null && s?.fetching === true && s.shown !== null && s.shown.text !== q.text
      );
    });
    return {
      kind: 'range',
      refusal: null,
      shown:
        merged === null || about === undefined
          ? null
          : {
              ...about,
              text: isOld ? '' : text,
              result: merged.result,
              durationMs: Math.max(...shown.map((s) => s.durationMs)),
            },
      error: null,
      fetching: live.some((r) => r.fetching),
      current: live.length > 0 && live.every((r) => r.current || r.error !== null),
      settled: live.length > 0 && live.every((r) => r.settled || r.error !== null),
      rerun,
    };
  }, [queries, runs, merged, main, rerun]);
}

export interface EarlierLines {
  /** Under the keys of the lines now. */
  readonly series: readonly SeriesFrame[];
  /** The places of the queries whose earlier lines couldn't be read. */
  readonly failed: readonly number[];
  /** All of it has been read, or failed. */
  readonly settled: boolean;
  readonly retry: () => void;
}

const NONE: readonly SeriesFrame[] = Object.freeze([]);
/** Each refresh asks for another time, so an old one is of no use for long. */
const KEPT_MS = 60_000;

/**
 * The same queries `agoMs` before, one read each, asked for once the present is there: it never waits for the past. While the
 * next one is out the last one stays. `agoMs` null: nothing is read.
 */
export function useEarlier(
  tenant: string,
  queries: readonly PromQuery[],
  runs: readonly ExploreRun[],
  window: { readonly fromMs: number; readonly toMs: number },
  agoMs: number | null,
): EarlierLines {
  const { fromMs, toMs } = window;
  const read = useQueries({
    queries: queries.map((q, i) => {
      const run = runs[i];
      const runAt = run?.runAt;
      const own = [tenant, q.text, q.raw, agoMs];
      return {
        // Not under `data`: a refresh has another `runScope`, and would else read it twice.
        queryKey: ['earlier', ...own, run?.runScope ?? null],
        enabled: agoMs !== null && runAt !== undefined && run?.current === true,
        retry: false,
        structuralSharing: false as const,
        gcTime: KEPT_MS,
        placeholderData: (
          before: readonly SeriesFrame[] | undefined,
          of: { readonly queryKey: readonly unknown[] } | undefined,
        ) =>
          agoMs !== null && own.every((x, k) => of?.queryKey[k + 1] === x) ? before : undefined,
        queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
          runAt === undefined || agoMs === null
            ? Promise.resolve(NONE)
            : runAt({ fromMs: fromMs - agoMs, toMs: toMs - agoMs }, signal),
      };
    }),
  });
  const stamp = read
    .map((r) => `${String(r.dataUpdatedAt)} ${r.status} ${String(r.isPlaceholderData)}`)
    .join('|');
  const lines = useMemo(
    () =>
      agoMs === null
        ? NONE
        : read.flatMap((r, i) => {
            const letter = isOfSeveral(queries) ? (queries[i]?.letter ?? '') : '';
            return (r.data ?? NONE).map((s) => ({ ...s, key: keyOf(letter, s.key) }));
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is new each time; `stamp` says when an answer is
    [stamp, agoMs, queries],
  );
  const wanted = agoMs === null ? [] : read.filter((_, i) => runs[i]?.runAt !== undefined);
  return {
    series: lines,
    failed: agoMs === null ? [] : read.flatMap((r, i) => (r.isError ? [i] : [])),
    settled:
      wanted.length > 0 && wanted.every((r) => r.isError || (r.isSuccess && !r.isPlaceholderData)),
    retry: () => {
      for (const r of read) if (r.isError) void r.refetch();
    },
  };
}
