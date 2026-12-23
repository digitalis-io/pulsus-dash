/**
 * The three reads of an alert event's page (#792 §4.2), each by itself: the event, its messages and its
 * series. A running event is read every 5 s.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  isApiError,
  type AlertEventDetail,
  type AlertEventRef,
  type RulePreview,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import {
  AGAIN,
  AGAIN_PAGES,
  idOf,
  isSending,
  NEWEST,
  OLDER,
  takeAgain,
  takeNewest,
  takeOlder,
  type Message,
  type Messages,
} from './eventMessages';
import { TOLD_LATE_MS } from './eventText';
import { POLL_MS } from './useEventList';

/** How often a message that is still being sent is read again once the rest is told. */
const SLOW_MS = 30_000;

/** An answer and when it was read. */
interface Told {
  readonly event: AlertEventDetail;
  readonly at: number;
}

export interface Read<T> {
  /** The last answer; null before one. */
  readonly data: T | null;
  readonly error: unknown;
  readonly fetching: boolean;
  readonly retry: () => void;
}

const keyOf = (r: AlertEventRef | null): readonly unknown[] => [
  'alertEvent',
  r?.rule,
  r?.instance,
  r?.at,
];

function read<T>(q: {
  data: T | undefined;
  error: unknown;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
}): Read<T> {
  return {
    data: q.data ?? null,
    error: q.error,
    fetching: q.isFetching,
    retry: () => void q.refetch(),
  };
}

export function useEvent(ref: AlertEventRef | null): Read<Told> {
  const api = useApi();
  const clock = useClock();
  const client = useQueryClient();
  const queryKey = [...keyOf(ref), 'event'];
  return read(
    useQuery({
      queryKey,
      queryFn: async ({ signal }): Promise<Told> => {
        const prior = client.getQueryData<Told>(queryKey)?.event;
        const event = await api.getAlertEvent(ref as AlertEventRef, prior, signal);
        return { event, at: clock.now() };
      },
      enabled: ref !== null,
      retry: false,
      staleTime: 0,
      refetchInterval: ({ state }) =>
        state.data !== undefined && state.data.event.end === undefined ? POLL_MS : false,
    }),
  );
}

export interface MessagesRead extends Read<Messages> {
  /** Reads the page after the last one; null when there is none. */
  readonly older: (() => void) | null;
  readonly olderPending: boolean;
  readonly olderFailed: boolean;
}

/**
 * The messages: the newest page every 5 s while people can still be told, once more after that, and then
 * every 30 s while one of them is still being sent, which can take a day. Those below that page are read
 * again only while they are being sent, every 30 s.
 */
export function useEventMessages(ref: AlertEventRef, end: number | undefined): MessagesRead {
  const api = useApi();
  const clock = useClock();
  const client = useQueryClient();
  const queryKey = [...keyOf(ref), 'messages'];
  const known = (): Messages | null => {
    const l = client.getQueryData<Messages>(queryKey);
    return l === undefined || l.over === true ? null : l;
  };
  const q = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<Messages> => {
      const first = await api.listAlertEventMessages(ref, { limit: NEWEST }, signal);
      const now = clock.now();
      const top = new Set(first.items.map(idOf));
      const sending = (known()?.items ?? []).filter((m) => isSending(m) && !top.has(idOf(m)));
      let left = sending.map(idOf);
      if (left.length === 0 || now - (known()?.again ?? 0) < SLOW_MS) {
        return takeNewest(known(), first, now);
      }
      const read: Message[] = [];
      let cursor = first.nextCursor;
      for (let i = 0; i < AGAIN_PAGES && left.length > 0 && cursor !== undefined; i += 1) {
        const page = await api.listAlertEventMessages(ref, { limit: AGAIN, cursor }, signal);
        read.push(...page.items);
        const got = new Set(page.items.map(idOf));
        left = left.filter((id) => !got.has(id));
        cursor = page.nextCursor;
      }
      return takeAgain(takeNewest(known(), first, now), read, left, now);
    },
    retry: false,
    staleTime: 0,
    refetchInterval: ({ state: { data } }) => {
      if (end === undefined || (data?.at ?? clock.now()) - end < TOLD_LATE_MS) return POLL_MS;
      return data?.items.some(isSending) === true ? SLOW_MS : false;
    },
  });
  const cursor = q.data?.cursor;
  const more = useMutation({
    mutationFn: (from: string) =>
      api.listAlertEventMessages(ref, { limit: OLDER, cursor: from }).then((page) => {
        client.setQueryData<Messages>(queryKey, (l) => l && takeOlder(l, from, page));
      }),
  });
  return {
    ...read(q),
    older:
      cursor === undefined
        ? null
        : () => {
            more.mutate(cursor);
          },
    olderPending: more.isPending,
    olderFailed: more.isError,
  };
}

/** The last series, and the range that was picked for them. */
interface LastSeries {
  readonly range: string;
  readonly series: RulePreview;
}

/**
 * The series over the window (null: it isn't known yet). The last ones stay while others are read, and
 * beside a failure when the same range had only moved on, unless the question itself was refused.
 */
export function useEventSeries(
  ref: AlertEventRef,
  w: { readonly fromMs: number; readonly toMs: number } | null,
): Read<RulePreview> {
  const api = useApi();
  const client = useQueryClient();
  const { search } = useTimeContext();
  const range = `${search.from} ${search.to}`;
  const last = [...keyOf(ref), 'series last'];
  const q = read<RulePreview>(
    useQuery({
      queryKey: [...keyOf(ref), 'series', w?.fromMs, w?.toMs],
      queryFn: async ({ signal }): Promise<RulePreview> => {
        const window = { from: w?.fromMs ?? 0, to: w?.toMs ?? 0 };
        const series = await api.getAlertEventSeries(ref, window, signal);
        client.setQueryData<LastSeries>(last, { range, series });
        return series;
      },
      enabled: w !== null,
      retry: false,
      staleTime: Infinity,
      placeholderData: keepPreviousData,
    }),
  );
  if (q.error === null) return q;
  if (isApiError(q.error, 'invalid')) return { ...q, data: null };
  const before = client.getQueryData<LastSeries>(last);
  return { ...q, data: q.data ?? (before?.range === range ? before.series : null) };
}

/** The header's Refresh reads all of it again, also of an alert that is over; the page stands meanwhile. */
export function useEventRefresh(ref: AlertEventRef | null): void {
  const { manualEpoch } = useTimeContext();
  const client = useQueryClient();
  const seen = useRef(manualEpoch);
  useEffect(() => {
    if (seen.current === manualEpoch) return;
    seen.current = manualEpoch;
    client.setQueryData<Messages>([...keyOf(ref), 'messages'], (l) => l && { ...l, over: true });
    void client.invalidateQueries({
      queryKey: keyOf(ref),
      predicate: (q) => q.queryKey[4] !== 'series last',
    });
  });
}

/** Acknowledges the run, or takes that back, then reads the event again, also when that was refused. */
export function useAck(ref: AlertEventRef) {
  const api = useApi();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ since, acked }: { readonly since: number; readonly acked: boolean }) =>
      api.setAlertAck(ref, since, acked),
    onSettled: () => client.invalidateQueries({ queryKey: [...keyOf(ref), 'event'] }),
  });
}
