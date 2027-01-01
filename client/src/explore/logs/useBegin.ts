/**
 * The query for the lines of everything (T07-042, T09-030): asked for when a query lacks a place to look in or may be about
 * everything, and again every 2 s while the server still looks at what it leaves out.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import type { LogBegin } from '../../api/logFields';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { isShown } from '../../data/isShown';
import { whenFree } from '../../data/whenFree';
import { setIn } from '../../editor/lang/logql/everything';
import type { LogQuery } from '../../editor/lang/logql/read';
import { tl } from '../../i18n/messages.logPage';
import type { LogFieldsAsk } from './useLogFields';

const AGAIN_MS = 2_000;
/** So often at most: a minute. */
const MOST = 30;

export interface Begin {
  readonly answer: LogBegin | null;
  /** The query; null while there is none. */
  readonly text: string | null;
  /** Nobody has answered yet, or hasn't been asked. */
  readonly isOpen: boolean;
  /** Why there is none; null while there is one or may be. */
  readonly why: 'refused' | 'slow' | 'no_labels' | 'failed' | null;
  readonly retry: () => void;
}

export function useBegin(ask: LogFieldsAsk, enabled: boolean): Begin {
  const api = useApi();
  const queryClient = useQueryClient();
  const anew = useRef(false);
  const filters = JSON.stringify(ask.filters.map((f) => [f.key, f.value]));
  const about = [ask.tenant, filters, ask.range];
  const { data, error, isFetching, refetch } = useQuery<LogBegin>({
    queryKey: ['logBegin', ...about, ask.epoch],
    enabled,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: false,
    // After Refresh now the same stands until the answer is there.
    placeholderData: (prev, before) =>
      about.every((v, i) => before?.queryKey[i + 1] === v) ? prev : undefined,
    refetchInterval: ({ state }) =>
      state.data?.pending === true && state.dataUpdateCount < MOST ? AGAIN_MS : false,
    queryFn: async ({ signal, queryKey }) => {
      const f = await api.logFields();
      const retry = anew.current;
      anew.current = false;
      return whenFree(
        signal,
        () => isShown(queryClient, queryKey),
        () =>
          f.begin(
            ask.tenant,
            {
              ...ask.window,
              ...(ask.filters.length === 0 ? {} : { filters: ask.filters }),
              ...(retry ? { retry } : {}),
            },
            signal,
          ),
      );
    },
  });
  const retry = useCallback(() => {
    anew.current = true;
    void refetch();
  }, [refetch]);
  return useMemo(() => {
    const answer = data ?? null;
    const text = answer?.text ?? null;
    const isOpen =
      text === null &&
      (isFetching || answer?.pending === true || (answer === null && error === null));
    const late = isApiError(error, 'timeout') ? 'slow' : 'failed';
    const why = text !== null || isOpen ? null : error !== null ? late : (answer?.reason ?? 'slow');
    return { answer, text, isOpen, why, retry };
  }, [data, error, isFetching, retry]);
}

/** What the page says of a query about everything: which lines it has, and which not. */
export interface EverythingNote {
  readonly label: string;
  /** There are lines without the label. */
  readonly others: boolean;
  /** What is left out, in a sentence; null when nothing is. */
  readonly without: string | null;
}

const PERCENT = new Intl.NumberFormat('en-GB', { style: 'percent', maximumFractionDigits: 0 });

/** Null for a query that isn't about everything. */
export function everythingNote(q: LogQuery, begin: LogBegin | null): EverythingNote | null {
  if (begin?.text == null || begin.label === null) return null;
  const set = setIn(q, begin.text);
  if (set.length === 0) return null;
  // The matchers that leave values out stand together or not at all.
  const left = set.length > 1 ? begin.without : [];
  const words = left.map(({ value, share }) =>
    share !== undefined
      ? tl('every.share', { value, share: PERCENT.format(share).replace('%', ' %') })
      : begin.pending
        ? value
        : tl('every.unknown', { value }),
  );
  return {
    label: begin.label,
    others: begin.covers === 'some',
    without: words.length === 0 ? null : tl('every.without', { what: words.join('; ') }),
  };
}
