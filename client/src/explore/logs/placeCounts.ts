/**
 * How many lines and errors each place of the log page's start has (concept of the query pages, §4): one read of the server
 * (T07-035), which knows what is too big to be counted. It is made again as the clock goes on, at most once a minute.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { LogPlace, LogPlacesResult } from '../../api/logFields';
import { useApi } from '../../app/providers';
import type { LogFieldsAsk } from './useLogFields';

/** Over a longer time counting everything takes too long for a page to begin with; the server refuses it. */
const LONGEST_MS = 86_400_000;
/** The server keeps an answer as long. */
const FRESH_MS = 60_000;
/** From then on the numbers are no longer those of the range that shows: later counts have failed. */
const OLD_MS = 5 * 60_000;

export interface PlaceCounts {
  /** Null until they are there. */
  readonly places: ReadonlyMap<string, LogPlace> | null;
  readonly failed: boolean;
  /** When `places` were counted, once that is some minutes behind the range; else null. */
  readonly oldAsOf: number | null;
  /** The range is too long to count. */
  readonly tooLong: boolean;
}

/** An answer, and the end of the range it was asked for. */
type Counted = LogPlacesResult & { readonly toMs: number };

/** The counts of the values of `label`; `wanted` once there is something to count. */
export function usePlaceCounts(
  ask: LogFieldsAsk,
  label: string | null,
  wanted: boolean,
): PlaceCounts {
  const api = useApi();
  const { fromMs, toMs } = ask.window;
  const tooLong = toMs - fromMs > LONGEST_MS;
  const enabled = wanted && label !== null && !tooLong;
  const filters = JSON.stringify(ask.filters.map((f) => [f.key, f.value]));
  const about = [ask.tenant, label, filters, ask.range];
  const question = JSON.stringify([...about, ask.epoch]);
  /** What was read last, also when nothing came of it. */
  const asked = useRef<{ readonly question: string; readonly toMs: number } | null>(null);
  const { data, isError, refetch } = useQuery<Counted>({
    queryKey: ['logPlaces', ...about, ask.epoch],
    enabled,
    // A count that isn't finished goes on with the next visit.
    staleTime: (q) => (q.state.data?.complete === false ? 0 : FRESH_MS),
    retry: false,
    // After Refresh now the numbers stay until the new ones are there.
    placeholderData: (prev, before) =>
      about.every((v, i) => before?.queryKey[i + 1] === v) ? prev : undefined,
    queryFn: async ({ signal }) => {
      asked.current = { question, toMs };
      const more = ask.filters.length === 0 ? {} : { filters: ask.filters };
      const req = { label: label ?? '', fromMs, toMs, ...more };
      return { ...(await (await api.logFields()).places(ask.tenant, req, signal)), toMs };
    },
  });
  // An auto-refresh moves the range, not the question.
  const last = data?.toMs;
  useEffect(() => {
    const at = asked.current?.question === question ? asked.current.toMs : last;
    if (enabled && at !== undefined && toMs - at >= FRESH_MS)
      void refetch({ cancelRefetch: false });
  }, [enabled, question, toMs, last, refetch]);
  return {
    places: enabled ? (data?.places ?? null) : null,
    failed: enabled && isError && data === undefined,
    oldAsOf: enabled && data !== undefined && toMs - data.toMs >= OLD_MS ? data.asOf : null,
    tooLong: wanted && tooLong,
  };
}
