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
  /** The source has all of it at hand, however far it was scrolled: a search costs it nothing. */
  readonly isListed: boolean;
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
/** Of what is typed the source takes so many bytes; the rows have to have all of it. */
const MOST_FIND = 256;
const { encode, decode } = { encode: new TextEncoder(), decode: new TextDecoder() };
/** As much of a text as the source takes, in whole letters. */
function findOf(text: string): string {
  const bytes = encode.encode(text);
  if (bytes.length <= MOST_FIND) return text;
  let end = MOST_FIND;
  while (((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return decode.decode(bytes.subarray(0, end));
}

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
  if (last.reason === 'reading') return soonest(last.retryAt);
  if (last.reason !== 'slow' || last.retryAt === undefined || isSearch) return false;
  return soonest(last.retryAt);
}
/** From now until the source wants to be asked again, but not at once. */
export const soonest = (retryAt: number | undefined): number =>
  Math.max(AGAIN_MS, (retryAt ?? 0) - Date.now());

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
    if (find !== '' && (isApiError(error, 'queryInvalid') || isRefused(error, RESERVED)))
      return 'none';
    return isRefused(error, SHORT) ? 'some' : 'failed';
  }
  if (last.listed === 'some') return last.reason ?? 'some';
  if (isPatched(pages)) return 'some';
  if (last.next !== undefined && sizeOf(pages ?? []) >= MOST_ROWS) return 'some';
  return pages?.every((p) => p.items.length === 0) === true && last.next === undefined
    ? 'none'
    : 'all';
}
/** Its pages are of two lists, so what fell between them is missing. */
const isPatched = (pages: readonly ListPage<unknown>[] | undefined) =>
  pages?.some((p) => p.changed === true) === true;
/** There are too many to look for so few letters. */
const SHORT = 'lists.find_short';
const RESERVED = 'query.reserved';
const isRefused = (error: unknown, why: string) =>
  isApiError(error) && error.fields.some((f) => f.pointer === '/find' && f.messageKey === why);

/** Of an entry, as no other of its list has it. */
export const nameOf = (x: ListedName | ListedValue) =>
  'name' in x ? x.name : `${x.label ?? ''}\n${x.value}`;

/** The entry to show for each name: the first, unless only a later one has been looked up. */
export function bestOf<T extends ListedName | ListedValue>(all: readonly T[]): Map<string, T> {
  const best = new Map<string, T>();
  for (const x of all) {
    const name = nameOf(x);
    const old = best.get(name);
    if (old === undefined || (!old.checked && x.checked)) best.set(name, x);
  }
  return best;
}

export function useList<K extends ListAsk['kind']>(
  s: ListScope,
  ask: ListAsk & { readonly kind: K },
  o: { readonly find?: string; readonly enabled: boolean },
): ListView<Listed[K]> {
  type T = Listed[K];
  const enabled = useVisible() && o.enabled;
  const text = o.find ?? '';
  const find = findOf(text);
  const isCut = find !== text;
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
  const isStuck = isFetchNextPageError;
  // One that failed is asked for by a person alone.
  const more = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isStuck)
      void fetchNextPage({ cancelRefetch: false });
  }, [hasNextPage, isFetchingNextPage, isStuck, fetchNextPage]);
  const retry = useCallback(() => {
    if (isStuck) {
      void fetchNextPage();
      return;
    }
    isAgain.current = true;
    void refetch();
  }, [isStuck, fetchNextPage, refetch]);
  return useMemo(() => {
    const got = data?.pages ?? (first === undefined ? [] : [first]);
    const best = bestOf(got.flatMap((p) => p.items));
    const whole = text.toLowerCase();
    const pages = got.map((p) =>
      p.items.flatMap((x) => {
        const name = nameOf(x);
        const mine = best.get(name);
        best.delete(name);
        const own = 'name' in x ? x.name : x.value;
        return mine === undefined || (isCut && !own.toLowerCase().includes(whole)) ? [] : [mine];
      }),
    );
    const own = data === undefined ? stateOf(undefined, error, find) : null;
    const state = own ?? (isStuck ? 'failed' : stateOf(data?.pages, null, find));
    const isShortNow = data === undefined && isRefused(error, SHORT);
    const last = data?.pages.at(-1);
    const isListed = last?.listed === 'all' && !isPatched(data?.pages);
    return {
      pages,
      rows: pages.flat(),
      state,
      isHere: isListed && last.next === undefined,
      isListed,
      isAnswered: data !== undefined || error !== null,
      total: got[0]?.total ?? null,
      minFind: isShortNow ? 3 : (got.at(-1)?.minFind ?? 1),
      missing: got[0]?.missing ?? [],
      hasMore: hasNextPage,
      more,
      retry,
    };
  }, [data, first, error, find, text, isCut, isStuck, hasNextPage, more, retry]);
}
