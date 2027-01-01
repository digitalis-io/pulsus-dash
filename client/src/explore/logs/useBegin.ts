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
/** Failures in a row. */
const MOST_FAILED = 3;

/** The last answer, how often was asked since somebody did, and how often in vain since that answer. */
interface Asked {
  readonly answer: LogBegin;
  readonly asked: number;
  readonly failed: number;
}

const goesOn = (a: Asked | undefined): boolean =>
  a?.answer.pending === true && a.asked < MOST && a.failed < MOST_FAILED;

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
  const { data, error, isFetching, refetch } = useQuery<Asked>({
    queryKey: ['logBegin', ...about, ask.epoch],
    enabled,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: false,
    // After Refresh now the same stands until the answer is there.
    placeholderData: (prev, before) =>
      about.every((v, i) => before?.queryKey[i + 1] === v) ? prev : undefined,
    refetchInterval: ({ state }) => (goesOn(state.data) ? AGAIN_MS : false),
    queryFn: async ({ signal, queryKey }) => {
      const f = await api.logFields();
      const retry = anew.current;
      anew.current = false;
      const before = queryClient.getQueryData<Asked>(queryKey);
      const asked = retry || before === undefined ? 1 : before.asked + 1;
      const answer = whenFree(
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
      try {
        return { answer: await answer, asked, failed: 0 };
      } catch (e) {
        if (signal.aborted || before === undefined) throw e;
        // What was found stays, and it is asked again a few times.
        return { answer: before.answer, asked, failed: retry ? 1 : before.failed + 1 };
      }
    },
  });
  const retry = useCallback(() => {
    anew.current = true;
    void refetch();
  }, [refetch]);
  return useMemo(() => {
    const isOn = goesOn(data);
    // Once the asking has ended nothing more follows.
    const answer = data === undefined ? null : { ...data.answer, pending: isOn };
    const text = answer?.text ?? null;
    const isOpen = text === null && (isFetching || isOn || (answer === null && error === null));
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

/**
 * Null for a query that isn't about everything. `before`: answers for other times. A query may come from one of these, and then
 * still leaves out what that says, though how much that is at this time isn't known.
 */
export function everythingNote(
  q: LogQuery,
  now: LogBegin | null,
  before: readonly LogBegin[] = [],
): EverythingNote | null {
  let begin: LogBegin | null = null;
  let set: readonly unknown[] = [];
  for (const b of now === null ? before : [now, ...before]) {
    const its = b.text === null ? [] : setIn(q, b.text);
    if (its.length > set.length) [begin, set] = [b, its];
  }
  if (begin?.label == null) return null;
  const isNow = begin === now;
  // The matchers that leave values out stand together or not at all.
  const left = set.length > 1 ? begin.without : [];
  const words = left.map(({ value, share }) =>
    share !== undefined && isNow
      ? tl('every.share', { value, share: PERCENT.format(share).replace('%', ' %') })
      : begin.pending || !isNow
        ? value
        : tl('every.unknown', { value }),
  );
  return {
    label: begin.label,
    others: isNow && begin.covers === 'some',
    without: words.length === 0 ? null : tl('every.without', { what: words.join('; ') }),
  };
}
