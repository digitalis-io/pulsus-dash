/**
 * The three reads of an alert event's page (#792 §4.2), each by itself: the event, its messages and its
 * series. A running event is read every 5 s; the messages as long, and for ten minutes after its end, when
 * the last ones go out.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AlertEventDetail,
  AlertEventMessages,
  AlertEventRef,
  RulePreview,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { useClock } from '../../state/useTimeContext';
import { TOLD_LATE_MS } from './eventText';
import { POLL_MS } from './useEventList';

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

export function useEventMessages(
  ref: AlertEventRef,
  end: number | undefined,
): Read<AlertEventMessages> {
  const api = useApi();
  const clock = useClock();
  return read(
    useQuery({
      queryKey: [...keyOf(ref), 'messages'],
      queryFn: ({ signal }) => api.listAlertEventMessages(ref, { limit: 200 }, signal),
      retry: false,
      staleTime: 0,
      refetchInterval: () =>
        end === undefined || clock.now() - end < TOLD_LATE_MS ? POLL_MS : false,
    }),
  );
}

/** The series over the window (null: it isn't known yet); the last ones stay while others are read. */
export function useEventSeries(
  ref: AlertEventRef,
  w: { readonly fromMs: number; readonly toMs: number } | null,
): Read<RulePreview> {
  const api = useApi();
  return read(
    useQuery({
      queryKey: [...keyOf(ref), 'series', w?.fromMs, w?.toMs],
      queryFn: ({ signal }) =>
        api.getAlertEventSeries(ref, { from: w?.fromMs ?? 0, to: w?.toMs ?? 0 }, signal),
      enabled: w !== null,
      retry: false,
      staleTime: Infinity,
      placeholderData: keepPreviousData,
    }),
  );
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
