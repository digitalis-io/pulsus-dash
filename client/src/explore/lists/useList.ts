/**
 * A list of any size on a query page (T07-041, SRF-091): its first hundred, more when they are asked for, and what is known
 * of the rest. A list that isn't looked at reads nothing. Each question has its own answer: a text that was typed since, other
 * filters or another source never show what was found before.
 */
import { useInfiniteQuery, useQuery, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  ListCount,
  ListedName,
  ListedValue,
  ListPage,
  ListsApi,
  ValuesRequest,
} from '../../api/lists';
import type { PromMatcher } from '../../api/promBrowse';
import { isApiError, type LabelFilter } from '../../api/types';
import { whenFree } from '../../data/whenFree';
import type { MetricKind } from '../metricKind';
import { useDelayedFlag } from '../useDelayedFlag';
import { useVisible } from './rest';

/** Where lists are asked for. */
export interface ListScope {
  readonly queryClient: QueryClient;
  readonly tenant: string;
  /** The range as written: an auto-refresh asks for nothing again. */
  readonly range: string;
  readonly window: () => { readonly fromMs: number; readonly toMs: number };
  readonly lists: () => Promise<ListsApi>;
}

/** What a list is of. */
export interface ListAsk {
  readonly kind: 'metrics' | 'labels' | 'values';
  /** The label whose values they are; absent: a text in all labels. */
  readonly of?: string;
  readonly matchers: readonly PromMatcher[];
  readonly filters: readonly LabelFilter[];
  readonly types?: readonly MetricKind[];
}

export interface Listed {
  readonly metrics: ListedName;
  readonly labels: ListedName;
  readonly values: ListedValue;
}

export type ListState =
  | 'all' // everything there is can be reached by scrolling
  | 'none' // … and there is nothing
  | 'some' // there are more than are listed
  | 'many' // over 1,000 values, and these are examples
  | 'reading'
  | 'slow'
  | 'refused'
  | 'busy'
  | 'failed';

export interface ListView<T> {
  /** As they came, page by page, none twice. */
  readonly pages: readonly (readonly T[])[];
  readonly rows: readonly T[];
  readonly state: ListState;
  /** Everything there is stands in `rows`. */
  readonly isHere: boolean;
  /** Its answer has come, or won't: until then `rows` are what was known without a read. */
  readonly isAnswered: boolean;
  readonly total: ListCount | null;
  /** The fewest letters that it can be searched by. */
  readonly minFind: 1 | 3;
  readonly missing: readonly string[];
  readonly hasMore: boolean;
  /** The next page; nothing when there is none, or one is on its way. */
  readonly more: () => void;
  /** A person asks again. */
  readonly retry: () => void;
}

/** What an answer is good for: as long as the server keeps it. */
export const KEEP_MS = 5 * 60_000;
export const KEEP = { staleTime: KEEP_MS, gcTime: KEEP_MS, retry: false } as const;
/** Rows of a list in the browser. */
export const MOST_ROWS = 1_000;
/** So long an answer may take before what is known already is asked for. */
export const FIRST_MS = 300;
/** A busy source, or a list that is still being read, is asked again after this. */
const AGAIN_MS = 3_000;
/** Of what is typed the source looks for so much; the rows have to have all of it. */
const MOST_FIND = 64;

interface Next {
  readonly after: string;
  readonly fromMs: number;
  readonly toMs: number;
}
type Page<T> = ListPage<T> & { readonly sent: Omit<Next, 'after'> };

export const keyOf = (s: ListScope, what: string, ask: ListAsk | null, ...more: unknown[]) =>
  ['lists', what, s.tenant, s.range, JSON.stringify(ask), ...more] as const;

/** One request for `ask`, sent again while there is no place for it. Of one that was replaced nobody hears: its signal is over. */
export async function askList<K extends ListAsk['kind']>(
  s: ListScope,
  ask: ListAsk & { readonly kind: K },
  more: Partial<Omit<ValuesRequest, 'matchers' | 'filters' | 'of'>>,
  signal: AbortSignal,
): Promise<ListPage<Listed[K]>> {
  const api = await s.lists();
  const { kind, of, types, ...about } = ask;
  const body = { ...s.window(), ...about, ...more };
  return whenFree(
    signal,
    () => !signal.aborted,
    () =>
      (kind === 'values'
        ? api.values(s.tenant, of === undefined ? body : { ...body, of }, signal)
        : api.names(
            s.tenant,
            { ...body, what: kind, ...(types === undefined ? {} : { types }) },
            signal,
          )) as unknown as Promise<ListPage<Listed[K]>>,
  );
}

const sizeOf = (pages: readonly ListPage<unknown>[]) =>
  pages.reduce((n, p) => n + p.items.length, 0);

/** When a list that isn't whole is asked for again by itself: one that was late at its own time, and a search only by hand. */
function againIn(last: ListPage<unknown> | undefined, error: unknown, isSearch: boolean) {
  if (last === undefined) return isApiError(error, 'busy') ? AGAIN_MS : false;
  if (last.reason === 'reading') return AGAIN_MS;
  if (last.reason !== 'slow' || last.retryAt === undefined || isSearch) return false;
  return Math.max(AGAIN_MS, last.retryAt - Date.now());
}

function stateOf(
  pages: readonly ListPage<unknown>[] | undefined,
  error: unknown,
  find: string,
): ListState {
  const last = pages?.at(-1);
  if (last === undefined) {
    if (error === null) return 'reading';
    if (isApiError(error, 'busy')) return 'busy';
    if (isApiError(error, 'tooBroad')) return 'refused';
    // Names that are the product's own are in no list.
    if (isApiError(error, 'queryInvalid') && find !== '') return 'none';
    return isShort(error, find) ? 'some' : 'failed';
  }
  if (last.listed === 'some') return last.reason ?? 'some';
  if (last.next !== undefined && sizeOf(pages ?? []) >= MOST_ROWS) return 'some';
  return pages?.every((p) => p.items.length === 0) === true && last.next === undefined
    ? 'none'
    : 'all';
}
/** There are too many to look for so few letters. */
const isShort = (error: unknown, find: string) =>
  isApiError(error, 'unknown') && find !== '' && Array.from(find).length < 3;

/** Of an entry, as no other of its list has it. */
export const nameOf = (x: ListedName | ListedValue) =>
  'name' in x ? x.name : `${x.label ?? ''}\n${x.value}`;

export function useList<K extends ListAsk['kind']>(
  s: ListScope,
  ask: ListAsk & { readonly kind: K },
  o: { readonly find?: string; readonly enabled: boolean },
): ListView<Listed[K]> {
  type T = Listed[K];
  const enabled = useVisible() && o.enabled;
  const find = (o.find ?? '').slice(0, MOST_FIND);
  const [page] = useState(() => Math.random().toString(36).slice(2));
  const isAgain = useRef(false);
  const key = keyOf(s, 'list', ask, find);
  const q = useInfiniteQuery({
    ...KEEP,
    queryKey: key,
    enabled,
    initialPageParam: null as Next | null,
    queryFn: async ({ signal, pageParam }): Promise<Page<T>> => {
      const { fromMs, toMs } = pageParam ?? s.window();
      const retry = pageParam === null && isAgain.current ? { retry: true } : {};
      isAgain.current = false;
      const more = { ...pageParam, fromMs, toMs, ...retry, ...(find === '' ? {} : { find, page }) };
      return { ...(await askList(s, ask, more, signal)), sent: { fromMs, toMs } };
    },
    getNextPageParam: (last, all) =>
      last.next === undefined || sizeOf(all) >= MOST_ROWS
        ? null
        : { after: last.next, ...last.sent },
    refetchInterval: ({ state }) =>
      (state.data?.pages.length ?? 0) > 1
        ? false // what somebody has scrolled to stays
        : againIn(state.data?.pages[0], state.error, find !== ''),
  });
  // The largest metrics, examples and what boards use are there long before a list that takes its time.
  const isLate = useDelayedFlag(enabled && q.data === undefined && q.error === null, FIRST_MS);
  const known = useQuery({
    ...KEEP,
    queryKey: [...key, 'known'],
    enabled: isLate,
    queryFn: ({ signal }) =>
      askList(s, ask, { wait: false, ...(find === '' ? {} : { find }) }, signal),
  });

  const { data, error, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = q;
  const { refetch } = q;
  const first = data === undefined ? known.data : undefined;
  const more = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage({ cancelRefetch: false });
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const isStuck = isFetchNextPageError;
  const retry = useCallback(() => {
    if (isStuck) {
      void fetchNextPage();
      return;
    }
    isAgain.current = true;
    void refetch();
  }, [isStuck, fetchNextPage, refetch]);
  return useMemo(() => {
    const seen = new Set<string>();
    const isNew = (x: T) => {
      const name = nameOf(x);
      return !seen.has(name) && seen.add(name).size > 0;
    };
    const got = data?.pages ?? (first === undefined ? [] : [first]);
    const pages = got.map((p) => p.items.filter(isNew));
    const own = data === undefined ? stateOf(undefined, error, find) : null;
    const state = own ?? (isStuck ? 'failed' : stateOf(data?.pages, null, find));
    const isShortNow = data === undefined && isShort(error, find);
    return {
      pages,
      rows: pages.flat(),
      state,
      isHere: data?.pages.at(-1)?.listed === 'all' && data.pages.at(-1)?.next === undefined,
      isAnswered: data !== undefined || error !== null,
      total: got[0]?.total ?? null,
      minFind: isShortNow ? 3 : (got.at(-1)?.minFind ?? 1),
      missing: got[0]?.missing ?? [],
      hasMore: hasNextPage,
      more,
      retry,
    };
  }, [data, first, error, find, isStuck, hasNextPage, more, retry]);
}
