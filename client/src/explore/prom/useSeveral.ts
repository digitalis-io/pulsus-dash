/**
 * The runs of the page's queries (SRF-030), each its own request with its own answer, error and cancellation, and the reads of
 * an earlier time beside them. One that fails leaves the others.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import type { SeriesFrame } from '../../data/frames';
import { LETTERS, type PromQuery } from '../../state/promParams';
import {
  useExploreRun,
  type ExploreRun,
  type ReadAt,
  type RunInput,
  type RunInputs,
  type RunOutcome,
} from '../useExploreRun';
import { keyOf, mergeAnswers, type Answer, type Merged } from './several';
import { isFilled, isOfSeveral, type QueryNow } from './nowDrawn';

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

/** The lines of all of them, once at least one has answered; null for a query alone. `now`: what each has; `kept`: their colours until now. */
export function useMerged(
  queries: readonly PromQuery[],
  now: readonly QueryNow[],
  kept: ReadonlyMap<string, number>,
): Merged | null {
  // What a query showed before it was hidden, for its colours.
  const [seen, setSeen] = useState<ReadonlyMap<string, RunOutcome>>(new Map());
  const held = new Map(
    now.flatMap((q) => {
      const shown = q.state === 'hidden' ? seen.get(q.letter) : q.shown;
      return shown == null ? [] : [[q.letter, shown] as const];
    }),
  );
  if (held.size !== seen.size || [...held].some(([l, o]) => seen.get(l) !== o)) setSeen(held);
  return useMemo(() => {
    if (!isOfSeveral(queries)) return null;
    return mergeAnswers(
      now.flatMap(({ at, letter, shown, units }): Answer[] =>
        shown === null || units === null
          ? []
          : [{ at, letter, text: shown.text, result: shown.result, units }],
      ),
      queries.flatMap((q) => {
        const before = q.hidden ? seen.get(q.letter) : undefined;
        return before === undefined ? [] : [{ letter: q.letter, result: before.result }];
      }),
      kept,
    );
  }, [queries, now, seen, kept]);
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
  const stop = useCallback(() => {
    for (const r of runs) if (r.fetching) r.stop();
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
        s?.kind !== null &&
        (s?.fetching === true || s?.stopped === true) &&
        s.shown !== null &&
        s.shown.text !== q.text
      );
    });
    const isStopped = live.some((r) => r.stopped) && !live.some((r) => r.fetching);
    const withLines = live.filter((r) => r.shown !== null);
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
      answers: live.length > 0 && live.every((r) => r.answers || r.error !== null),
      rerun,
      stop,
      stopped: isStopped,
      old:
        !isStopped || !withLines.some((r) => r.old !== null)
          ? null
          : withLines.every((r) => r.old !== null)
            ? 'all'
            : 'some',
      inParts: live.some((r) => r.inParts),
    };
  }, [queries, runs, merged, main, rerun, stop]);
}

export interface EarlierLines {
  /** Under the keys of the lines now. */
  readonly series: readonly SeriesFrame[];
  /** The places of the queries whose earlier lines couldn't be read. */
  readonly failed: readonly number[];
  /** Those of which the source gave only a part: a line that isn't there may have been. */
  readonly parts: readonly number[];
  /** Of those that have been read for the present that is shown: the places of the queries, and their lines. */
  readonly read: { readonly of: readonly number[]; readonly series: readonly SeriesFrame[] };
  /** The places of those that are read now for another question than the lines that show; a refresh of these is none. */
  readonly out: readonly number[];
  /** Of those that were stopped. */
  readonly stopped: readonly number[];
  /** All of it has been read, or failed. */
  readonly settled: boolean;
  /** Ends the reads that are out. */
  readonly stop: () => void;
  /** Reads again what failed or was stopped. */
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
  /** The range as it is written, which a refresh keeps. */
  readonly range: string;
}

type EarlierAnswer = Awaited<ReturnType<ReadAt>> & { readonly range: string };

/** The one read of a query. While the next is out the last one stays, if it is of the same question. */
function useEarlierOf(
  q: PromQuery | undefined,
  run: ExploreRun | undefined,
  { tenant, filters, fromMs, toMs, agoMs, range }: EarlierInput,
) {
  const queryClient = useQueryClient();
  const readAt = run?.readAt;
  const own = [tenant, q?.text ?? '', q?.raw === true, agoMs, filters];
  // Not under `data`: a refresh has another `runScope`, and would else read it twice.
  const queryKey = ['earlier', ...own, run?.runScope ?? null];
  const id = JSON.stringify(queryKey);
  const [stoppedAt, setStoppedAt] = useState('');
  const isStopped = stoppedAt === id;
  if (stoppedAt !== '' && !isStopped) setStoppedAt('');
  const read = useQuery({
    queryKey,
    enabled: agoMs !== null && readAt !== undefined && run?.current === true && !isStopped,
    retry: false,
    structuralSharing: false,
    gcTime: KEPT_MS,
    placeholderData: (before: EarlierAnswer | undefined, of) =>
      own.every((x, k) => of?.queryKey[k + 1] === x) ? before : undefined,
    queryFn: async ({ signal }): Promise<EarlierAnswer> => ({
      range,
      ...(readAt === undefined || agoMs === null
        ? { series: NONE, isPart: false }
        : await readAt({ fromMs: fromMs - agoMs, toMs: toMs - agoMs }, signal)),
    }),
  });
  const hasOwn = read.data?.range === range;
  return {
    read,
    isOut: read.isFetching && !hasOwn,
    isStopped: isStopped && !read.isFetching && !hasOwn,
    stop: () => {
      setStoppedAt(id);
      void queryClient.cancelQueries({ queryKey, exact: true });
    },
    again: () => {
      // What was stopped is read by being wanted again.
      if (isStopped) setStoppedAt('');
      else void read.refetch();
    },
  };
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
  const each = byLetter(queries, [a, b, c, d, e, f]).map((r, i) =>
    agoMs === null || runs[i]?.runAt === undefined ? null : r,
  );
  const read = each.map((r) => r?.read ?? null);
  const stamp = read
    .map((r) =>
      r === null ? '' : `${String(r.dataUpdatedAt)} ${r.status} ${String(r.isPlaceholderData)}`,
    )
    .join('|');
  const lines = useMemo(
    () =>
      read.map((r, i) => {
        const letter = isOfSeveral(queries) ? (queries[i]?.letter ?? '') : '';
        const series = (r?.data?.series ?? NONE).map((s) => ({ ...s, key: keyOf(letter, s.key) }));
        return { at: i, series, isRead: r?.isSuccess === true && !r.isPlaceholderData };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is new each time; `stamp` says when an answer is
    [stamp, agoMs, queries],
  );
  const series = useMemo(() => lines.flatMap((l) => l.series), [lines]);
  const done = useMemo(() => {
    const all = lines.filter((l) => l.isRead);
    return { of: all.map((l) => l.at), series: all.flatMap((l) => l.series) };
  }, [lines]);
  // Where there is no present nobody waits for the past.
  const wanted = read.filter((_, i) => runs[i]?.error === null && runs[i].refusal === null);
  return {
    series,
    read: done,
    parts: read.flatMap((r, i) => (r?.data?.isPart === true ? [i] : [])),
    failed: read.flatMap((r, i) => (r?.isError === true ? [i] : [])),
    out: each.flatMap((r, i) => (r?.isOut === true ? [i] : [])),
    stopped: each.flatMap((r, i) => (r?.isStopped === true ? [i] : [])),
    settled:
      wanted.some((r) => r !== null) &&
      wanted.every((r) => r === null || r.isError || (r.isSuccess && !r.isPlaceholderData)),
    stop: () => {
      for (const r of each) if (r?.isOut === true) r.stop();
    },
    retry: () => {
      for (const r of each) if (r?.read.isError === true || r?.isStopped === true) r.again();
    },
  };
}
