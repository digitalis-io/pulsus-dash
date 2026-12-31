/** Reading silences: those in effect for the mark in the header, all for the list, and what a form would cover. */
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type { Api } from '../../api/Api';
import type { Silence, SilenceInput, SilencePreview, SilenceState } from '../../api/silences';
import { isApiError, type ApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { withTimeout } from '../../data/requestTimeout';
import type { Clock } from '../../state/clock';
import { useClock } from '../../state/useTimeContext';
import { boundaryDue, useWallClock } from '../../state/wallClock';
import { noteServerTime, serverNow, useAhead } from './serverClock';
import { MIN } from './zoned';

const KEY = 'silences';
/** How often what is shown is read again. */
const LIVE_MS = 30_000;
const PAGE = 200;
/** More can't be there (500 that aren't over). */
const PAGES = 4;

const dueNextMinute = boundaryDue(MIN);
/** The time now by the server's clock, again each minute. */
export function useNow(): number {
  const clock = useClock();
  const ahead = useAhead();
  useWallClock(dueNextMinute);
  return clock.now() - ahead;
}

export const invalidateSilences = (qc: QueryClient): Promise<void> =>
  qc.invalidateQueries({ queryKey: [KEY] });

async function readAll(
  api: Api,
  clock: Clock,
  state: readonly SilenceState[],
  signal: AbortSignal,
): Promise<readonly Silence[]> {
  const silences = await api.silences();
  const out: Silence[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < PAGES; i++) {
    const page = await withTimeout(signal, (s) =>
      silences.list({ state, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) }, s),
    );
    if (page.at !== undefined) noteServerTime(page.at, clock.now());
    out.push(...page.items);
    cursor = page.nextCursor;
    if (cursor === undefined) break;
  }
  return out;
}

/** How soon one is read again that the server had as active still when its time ran out. */
const OVER_MS = 5_000;

/** When the next of them begins or ends, and never later than `LIVE_MS`: it is read again then. */
function dueIn(silences: readonly Silence[] | undefined, now: number): number {
  const next = (silences ?? [])
    .flatMap((s) => (s.window === undefined ? [] : [s.window.start, s.window.end]))
    .filter((ms) => ms > now)
    .map((ms) => ms - now + 1_000);
  if (silences?.some((s) => s.state === 'active' && (s.window?.end ?? now + 1) <= now) === true) {
    next.push(OVER_MS);
  }
  return Math.max(1_000, Math.min(LIVE_MS, ...next));
}

/** `now`: those in effect, with those that can't be read; `open`: all that aren't over. */
export function useSilences(which: 'now' | 'open') {
  const api = useApi();
  const clock = useClock();
  return useQuery({
    queryKey: [KEY, which],
    queryFn: ({ signal }) =>
      readAll(
        api,
        clock,
        which === 'now' ? ['active', 'unreadable'] : ['active', 'planned', 'unreadable'],
        signal,
      ),
    staleTime: 5_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: (q) => dueIn(q.state.data, serverNow(clock)),
  });
}

export type Doubt = { readonly kind: 'unknown' } | { readonly kind: 'old'; readonly at: number };
/** What isn't known of the present silences: any of them, or what became of them since `at` (the browser's time). Null: nothing. */
export function doubtOf(read: ReturnType<typeof useSilences>): Doubt | null {
  if (read.data !== undefined) {
    return read.isError || read.isPaused ? { kind: 'old', at: read.dataUpdatedAt } : null;
  }
  // The first read takes a moment; one that failed, or can't be made, isn't "nothing is silenced".
  return read.failureCount > 0 || read.isError || read.isPaused ? { kind: 'unknown' } : null;
}

/** The notice before a silence ends (ALR-077): a one-off, a quarter of an hour before, while what it mutes still fires. */
const SOON_MS = 15 * MIN;

export const isSoon = (s: Silence, now: number): boolean =>
  s.state === 'active' &&
  s.schedule?.repeat === undefined &&
  s.window !== undefined &&
  s.window.end - now < SOON_MS &&
  s.muting > 0;

/** Those that are over, the last first. */
export function useEnded() {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: [KEY, 'ended'],
    queryFn: async ({ pageParam, signal }) => {
      const silences = await api.silences();
      return withTimeout(signal, (s) =>
        silences.list(
          { state: ['ended'], limit: 8, ...(pageParam === '' ? {} : { cursor: pageParam }) },
          s,
        ),
      );
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor,
    refetchOnWindowFocus: 'always',
  });
}

export function useSilence(uid: string | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: [KEY, 'one', uid],
    queryFn: async ({ signal }) => (await api.silences()).get(uid ?? '', signal),
    enabled: uid !== undefined,
    // The form keeps what it was opened with; a save says when somebody else changed it.
    staleTime: Infinity,
    gcTime: 0,
  });
}

/** `value` once it has stayed for a moment. */
export function useRested(value: string, ms: number): string {
  const [rested, setRested] = useState(value);
  useEffect(() => {
    if (rested === value) return undefined;
    const id = window.setTimeout(() => {
      setRested(value);
    }, ms);
    return () => {
      window.clearTimeout(id);
    };
  }, [value, rested, ms]);
  return rested;
}

const REST_MS = 200;
/** What is muted now changes while a form is open. */
const COUNT_MS = 15_000;

const isLongAgo = (ms: number): boolean => Date.now() - ms > 2 * COUNT_MS;

export interface Counted {
  /** The last answer, also to the question before; null: none yet. */
  readonly shown: SilencePreview | null;
  /** `shown` is the answer to what the form says now. */
  readonly fresh: boolean;
  /** Why there is none for it. */
  readonly wrong: ApiError | null;
  readonly retry: () => void;
  /** Nothing is chosen, so there is nothing to count. */
  readonly nothing: boolean;
}

/** What the silence of a form would do; null: nothing is chosen. */
export function useCounted(body: SilenceInput | null): Counted {
  const api = useApi();
  const text = body === null ? '' : JSON.stringify(body);
  const rested = useRested(text, REST_MS);
  const read = useQuery({
    queryKey: [KEY, 'preview', rested],
    queryFn: async ({ signal }) => {
      const silences = await api.silences();
      return withTimeout(signal, (s) => silences.preview(JSON.parse(rested) as SilenceInput, s));
    },
    enabled: rested !== '' && rested === text,
    placeholderData: keepPreviousData,
    refetchInterval: COUNT_MS,
    refetchOnWindowFocus: 'always',
    staleTime: 0,
    gcTime: 60_000,
    // A refusal stays one.
    retry: (n, e) => n < 1 && !isApiError(e, 'invalid') && !isApiError(e, 'forbidden'),
  });
  // The numbers before stay in sight while there are no new ones.
  const [last, setLast] = useState<SilencePreview | null>(null);
  if (read.data !== undefined && read.data !== last) setLast(read.data);
  const { refetch } = read;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  // An answer to the same question from before counts only once it has been asked again; and one from before the window was hidden,
  // where nothing is read, not while it is read again.
  const isOld = read.isFetching && isLongAgo(read.dataUpdatedAt);
  const settled = rested === text && !read.isPlaceholderData && read.isFetchedAfterMount && !isOld;
  const error = settled && read.error !== null ? read.error : null;
  return {
    shown: text === '' ? null : (read.data ?? last),
    fresh: text !== '' && settled && read.data !== undefined && error === null,
    wrong: text === '' ? null : (error as ApiError | null),
    retry,
    nothing: text === '',
  };
}
