/**
 * The runs of the page's queries (SRF-030), each its own request with its own answer, error and cancellation, and the reads of
 * an earlier time beside them. One that fails leaves the others.
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import type { SeriesFrame } from '../../data/frames';
import { LETTERS, type PromQuery } from '../../state/promParams';
import type { PanelUnits } from '../../vis/units';
import {
  useExploreRun,
  type ExploreRun,
  type RunInput,
  type RunInputs,
  type RunOutcome,
} from '../useExploreRun';
import { keyOf, mergeAnswers, scalesOf, type Answer, type Merged } from './several';

export interface SeveralInput extends Omit<RunInput, 'q' | 'inputs'> {
  readonly queries: readonly PromQuery[];
  /** Whether each runs: it has a metric, or somebody asked for it. */
  readonly runs: readonly boolean[];
  readonly inputs: Omit<RunInputs, 'rate'>;
}

/** Every query's run, in their order. There is one at least, if only a blank one. */
export type Runs = readonly [ExploreRun, ...ExploreRun[]];

/** The places of letters: whatever is kept of a query is under its letter, never under its place among the others. */
const SLOTS = Array.from(LETTERS);
/** What `slots`, one for each letter, have for each of the queries. */
function byLetter<T>(
  queries: readonly PromQuery[],
  slots: readonly [T, ...T[]],
): readonly [T, ...T[]] {
  const [first, ...rest] = queries.map((x) => slots[SLOTS.indexOf(x.letter)] ?? slots[0]);
  return [first ?? slots[0], ...rest];
}

export function useRuns({ queries, runs, inputs, ...common }: SeveralInput): Runs {
  const { lang, degraded, stepMs, bars = false } = inputs;
  const [rated, raw] = useMemo((): readonly [RunInputs, RunInputs] => {
    const all = { lang, degraded, stepMs, bars };
    return [
      { ...all, rate: true },
      { ...all, rate: false },
    ];
  }, [lang, degraded, stepMs, bars]);
  const of = (slot: number): RunInput => {
    const at = queries.findIndex((x) => x.letter === SLOTS[slot]);
    const mine = queries[at];
    return {
      ...common,
      q: runs[at] === true ? (mine?.text ?? '') : '',
      inputs: mine?.raw === true ? raw : rated,
      // Its last answer stays while the next is out, but not for another query that gets the letter later.
      forget: mine === undefined || !isFilled(mine),
    };
  };
  // One for each letter: one that has no text asks for nothing.
  const a = useExploreRun(of(0));
  const b = useExploreRun(of(1));
  const c = useExploreRun(of(2));
  const d = useExploreRun(of(3));
  const e = useExploreRun(of(4));
  const f = useExploreRun(of(5));
  return useMemo(() => byLetter(queries, [a, b, c, d, e, f]), [queries, a, b, c, d, e, f]);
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

/**
 * Whether the numbers of query `at` stand on the axis on the left, where a limit is: true only when that is known, so when
 * the first of the chart, whose unit that axis has, and the query itself have answered.
 */
export function isOnLeft(
  queries: readonly PromQuery[],
  runs: readonly ExploreRun[],
  merged: Merged | null,
  at: number,
): boolean {
  if (!isOfSeveral(queries)) return true;
  const first = queries.findIndex((q, i) => {
    const r = runs[i];
    return isFilled(q) && !q.hidden && r?.kind != null && r.shown?.result.kind !== 'string';
  });
  if (at === first) return true;
  const has = (i: number) => runs[i]?.shown != null && runs[i].shown.text === queries[i]?.text;
  if (merged?.measures[0]?.at !== first || !has(first) || !has(at)) return false;
  const nth = merged.measures.findIndex((m) => m.at === at);
  return nth >= 0 && scalesOf(merged.measures).onRight[nth] === false;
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

/** What the reads of an earlier time have in common. */
interface EarlierInput {
  readonly tenant: string;
  /** The label filters, as text. */
  readonly filters: string;
  readonly fromMs: number;
  readonly toMs: number;
  readonly agoMs: number | null;
}

/** The one read of a query. While the next is out the last one stays, if it is of the same question. */
function useEarlierOf(
  q: PromQuery | undefined,
  run: ExploreRun | undefined,
  { tenant, filters, fromMs, toMs, agoMs }: EarlierInput,
) {
  const runAt = run?.runAt;
  const own = [tenant, q?.text ?? '', q?.raw === true, agoMs, filters];
  return useQuery({
    // Not under `data`: a refresh has another `runScope`, and would else read it twice.
    queryKey: ['earlier', ...own, run?.runScope ?? null],
    enabled: agoMs !== null && runAt !== undefined && run?.current === true,
    retry: false,
    structuralSharing: false,
    gcTime: KEPT_MS,
    placeholderData: (before: readonly SeriesFrame[] | undefined, of) =>
      own.every((x, k) => of?.queryKey[k + 1] === x) ? before : undefined,
    queryFn: ({ signal }) =>
      runAt === undefined || agoMs === null
        ? Promise.resolve(NONE)
        : runAt({ fromMs: fromMs - agoMs, toMs: toMs - agoMs }, signal),
  });
}

/**
 * The same queries `agoMs` before, one read each, asked for once the present is there: it never waits for the past.
 * `agoMs` null: nothing is read.
 */
export function useEarlier(
  queries: readonly PromQuery[],
  runs: readonly ExploreRun[],
  input: EarlierInput,
): EarlierLines {
  const { agoMs } = input;
  const at = (slot: number) => queries.findIndex((x) => x.letter === SLOTS[slot]);
  const a = useEarlierOf(queries[at(0)], runs[at(0)], input);
  const b = useEarlierOf(queries[at(1)], runs[at(1)], input);
  const c = useEarlierOf(queries[at(2)], runs[at(2)], input);
  const d = useEarlierOf(queries[at(3)], runs[at(3)], input);
  const e = useEarlierOf(queries[at(4)], runs[at(4)], input);
  const f = useEarlierOf(queries[at(5)], runs[at(5)], input);
  // Not of one that is hidden, or has nothing to be read.
  const read = byLetter(queries, [a, b, c, d, e, f]).map((r, i) =>
    agoMs === null || runs[i]?.runAt === undefined ? null : r,
  );
  const stamp = read
    .map((r) =>
      r === null ? '' : `${String(r.dataUpdatedAt)} ${r.status} ${String(r.isPlaceholderData)}`,
    )
    .join('|');
  const series = useMemo(
    () =>
      read.flatMap((r, i) => {
        const letter = isOfSeveral(queries) ? (queries[i]?.letter ?? '') : '';
        return (r?.data ?? NONE).map((s) => ({ ...s, key: keyOf(letter, s.key) }));
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is new each time; `stamp` says when an answer is
    [stamp, agoMs, queries],
  );
  // Where there is no present nobody waits for the past.
  const wanted = read.filter((_, i) => runs[i]?.error === null && runs[i].refusal === null);
  return {
    series,
    failed: read.flatMap((r, i) => (r?.isError === true ? [i] : [])),
    settled:
      wanted.some((r) => r !== null) &&
      wanted.every((r) => r === null || r.isError || (r.isSuccess && !r.isPlaceholderData)),
    retry: () => {
      for (const r of read) if (r?.isError === true) void r.refetch();
    },
  };
}
