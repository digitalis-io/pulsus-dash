/**
 * The reads of the PromQL page's lists (T07-036, T07-037): one key for each question, kept for as long as the server keeps
 * it, behind the page's gate. An auto-refresh asks none of them again: the key has the range as written, not its times.
 */
import {
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useQueries,
  useQuery,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Api } from '../../api/Api';
import type { LabelHead, PromBrowseApi, PromMatcher } from '../../api/promBrowse';
import type { LabelFilter } from '../../api/types';
import { whenFree } from '../../data/whenFree';
import { withOwn, type ReadGate } from '../query/readGate';
import type { Previews } from './usePreviews';
import {
  canon,
  FactStore,
  KEEP_MS,
  type FactNeed,
  type FacetsNeed,
  type PairingNeed,
} from './facts';

/** Where the reads are asked, and what about. */
export interface PromScope {
  readonly api: Api;
  readonly queryClient: QueryClient;
  readonly tenant: string;
  /** The range as written. */
  readonly range: string;
  readonly window: () => { readonly fromMs: number; readonly toMs: number };
  readonly filters: readonly LabelFilter[];
  readonly facts: FactStore;
  /** The small charts. */
  readonly previews: Previews;
}

/** The page's API: what is asked for comes before what is beside it (T09 §4.9). */
export function gatedPromApi(api: Api, gate: ReadGate): Api {
  return withOwn(api, {
    queryRange: (tenant, req, signal) =>
      gate.run(0, signal, () => api.queryRange(tenant, req, signal)),
    queryInstant: (tenant, req, signal) =>
      gate.run(0, signal, () => api.queryInstant(tenant, req, signal)),
    promBrowse: async (): Promise<PromBrowseApi> => {
      const p = await api.promBrowse();
      return {
        startMetrics: (tenant, signal) => gate.run(2, signal, () => p.startMetrics(tenant, signal)),
        startLabels: (tenant, signal) => gate.run(3, signal, () => p.startLabels(tenant, signal)),
        lists: (tenant, ask, signal) => gate.run(2, signal, () => p.lists(tenant, ask, signal)),
        heads: (tenant, ask, signal) => gate.run(4, signal, () => p.heads(tenant, ask, signal)),
        values: (tenant, ask, signal) => gate.run(2, signal, () => p.values(tenant, ask, signal)),
        facets: (tenant, ask, signal) => gate.run(1, signal, () => p.facets(tenant, ask, signal)),
        pairing: (tenant, ask, signal) => gate.run(1, signal, () => p.pairing(tenant, ask, signal)),
        lenders: (tenant, ask, signal) => gate.run(5, signal, () => p.lenders(tenant, ask, signal)),
        // Nobody asked for them: after all else.
        previews: (tenant, ask, signal) =>
          gate.run(6, signal, () => p.previews(tenant, ask, signal)),
      };
    },
  });
}

const KEEP = { staleTime: KEEP_MS, gcTime: KEEP_MS, retry: false } as const;

const keyOf = (s: PromScope, what: string, ...more: readonly unknown[]) =>
  [
    'promLists',
    what,
    s.tenant,
    s.range,
    JSON.stringify(s.filters.map((f) => [f.key, f.value])),
    ...more,
  ] as const;

/** A read of one question, asked again by itself while the server is busy. */
function read<T, const K extends readonly unknown[]>(
  s: Pick<PromScope, 'api'>,
  key: K,
  send: (p: PromBrowseApi, signal: AbortSignal) => Promise<T>,
) {
  return queryOptions({
    ...KEEP,
    queryKey: key,
    queryFn: async ({ signal }) => {
      const p = await s.api.promBrowse();
      return whenFree(
        signal,
        () => !signal.aborted,
        () => send(p, signal),
      );
    },
  });
}

const whenOf = (s: PromScope) => ({
  ...s.window(),
  ...(s.filters.length === 0 ? {} : { filters: s.filters }),
});

/** All metrics and all labels of the last hour, whatever the range. */
export const startMetrics = (s: Pick<PromScope, 'api' | 'queryClient' | 'tenant'>) =>
  read(s, ['promStart', 'metrics', s.tenant], (p, signal) => p.startMetrics(s.tenant, signal));
export const startLabels = (s: Pick<PromScope, 'api' | 'queryClient' | 'tenant'>) =>
  read(s, ['promStart', 'labels', s.tenant], (p, signal) => p.startLabels(s.tenant, signal));

export function facetsQuery(s: PromScope, ask: FacetsNeed) {
  const { metric, matchers, label = '', contains = '', only = [], limit = 0 } = ask;
  const key = keyOf(s, 'facets', metric, canon(matchers), label, contains, only.join('\n'), limit);
  return read(s, key, async (p, signal) => {
    const f = await p.facets(s.tenant, { ...ask, ...whenOf(s) }, signal);
    s.facts.put(ask, f);
    return f;
  });
}

export function pairingQuery(s: PromScope, ask: PairingNeed) {
  const key = keyOf(
    s,
    'pairing',
    ask.metric,
    canon(ask.matchers),
    ask.with.metric,
    canon(ask.with.matchers),
    ask.on ?? null,
  );
  return read(s, key, async (p, signal) => {
    const r = await p.pairing(s.tenant, { ...ask, ...whenOf(s) }, signal);
    s.facts.putPairing(ask, r);
    return r;
  });
}

/** Reads what an edit missed. False when anything couldn't be read. */
export async function readNeeds(s: PromScope, needs: readonly FactNeed[]): Promise<boolean> {
  const read = (n: FactNeed): Promise<unknown> =>
    n.kind === 'start'
      ? s.queryClient.query(startMetrics(s))
      : n.kind === 'facets'
        ? // The store had none, or an old one, whatever is kept here.
          s.queryClient.query({ ...facetsQuery(s, n.ask), staleTime: 0 })
        : s.queryClient.query({ ...pairingQuery(s, n.ask), staleTime: 0 });
  const unique = [...new Map(needs.map((n) => [JSON.stringify(n), n])).values()];
  const done = await Promise.allSettled(unique.map(read));
  return done.every((d) => d.status === 'fulfilled');
}

// Hooks.

const subscribeVisible = (l: () => void) => {
  document.addEventListener('visibilitychange', l);
  return () => {
    document.removeEventListener('visibilitychange', l);
  };
};
/** A tab that nobody sees reads nothing. */
export const useVisible = (): boolean =>
  useSyncExternalStore(subscribeVisible, () => document.visibilityState !== 'hidden');

/** How long the keys rest before anything is read. */
export const REST_MS = 300;

/** `value` once it has rested, or at once with `now`: a press isn't typing. */
export function useRested(value: string, now: boolean): string {
  const [rested, setRested] = useState(value);
  if (now && rested !== value) setRested(value);
  useEffect(() => {
    if (rested === value) return undefined;
    const t = setTimeout(() => {
      setRested(value);
    }, REST_MS);
    return () => {
      clearTimeout(t);
    };
  }, [value, rested]);
  return now ? value : rested;
}

/** The names of the metrics, or of the labels, of the series that match. */
export function useNames(
  s: PromScope,
  want: 'names' | 'labels',
  matchers: readonly PromMatcher[],
  enabled: boolean,
  /** Only those with this text in them. */
  contains = '',
) {
  const visible = useVisible();
  const key = keyOf(s, 'names', want, canon(matchers), contains);
  const more = contains === '' ? {} : { contains };
  return useQuery({
    ...read(s, key, (p, signal) =>
      p.lists(s.tenant, { matchers, want, ...more, ...whenOf(s) }, signal),
    ),
    enabled: enabled && visible,
    placeholderData: keepPreviousData,
  });
}

/** The labels and values of several selectors at once; the first is the one that the lists show. */
export function useFacets(s: PromScope, asks: readonly FacetsNeed[]) {
  const visible = useVisible();
  // Two sides may ask the same: that is one read.
  const places = new Map<string, number>();
  const at = asks.map((ask) => {
    const key = JSON.stringify(ask);
    const place = places.get(key) ?? places.size;
    places.set(key, place);
    return place;
  });
  const answers = useQueries({
    queries: asks
      .filter((_, i) => at.indexOf(at[i] ?? 0) === i)
      .map((ask) => ({ ...facetsQuery(s, ask), enabled: visible })),
  });
  return at.flatMap((place) => answers[place] ?? []);
}

export function usePairing(s: PromScope, ask: PairingNeed | null) {
  const visible = useVisible();
  const none = { metric: '', matchers: [], with: { metric: '', matchers: [] } };
  return useQuery({ ...pairingQuery(s, ask ?? none), enabled: ask !== null && visible });
}

/** The metrics that can lend a label to the series of one. */
export function useLenders(s: PromScope, ask: Omit<FacetsNeed, 'label'> | null) {
  const visible = useVisible();
  const { metric, matchers } = ask ?? { metric: '', matchers: [] };
  return useQuery({
    ...read(s, keyOf(s, 'lenders', metric, canon(matchers)), (p, signal) =>
      p.lenders(s.tenant, { metric, matchers, ...whenOf(s) }, signal),
    ),
    enabled: ask !== null && visible,
  });
}

/** Values found by a part of them, in one label or, step by step, in all. */
export function useFoundValues(
  s: PromScope,
  a: {
    readonly contains: string;
    readonly label: string | null;
    readonly matchers: readonly PromMatcher[];
  },
  enabled: boolean,
) {
  const visible = useVisible();
  const { contains, label, matchers } = a;
  return useInfiniteQuery({
    ...KEEP,
    queryKey: keyOf(s, 'values', contains, label, canon(matchers)),
    enabled: enabled && visible && contains !== '',
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const p = await s.api.promBrowse();
      const ask = {
        contains,
        matchers,
        ...(label === null ? { after: pageParam } : { label }),
        ...whenOf(s),
      };
      return whenFree(
        signal,
        () => !signal.aborted,
        () => p.values(s.tenant, ask, signal),
      );
    },
    getNextPageParam: (last) => (last.searched < last.of ? last.searched : undefined),
  });
}

/** The first values of one label, before a metric is chosen: the most that the server gives with their numbers. */
export function useLabelHead(s: PromScope, matchers: readonly PromMatcher[], label: string | null) {
  const visible = useVisible();
  const key = keyOf(s, 'head', label, canon(matchers));
  return useQuery({
    ...read(s, key, async (p, signal) => {
      const labels = [label ?? ''];
      const [head] = await p.heads(
        s.tenant,
        { matchers, labels, values: 20, ...whenOf(s) },
        signal,
      );
      if (head === undefined || head.failed === true) throw new Error('the values were not read');
      return head;
    }),
    enabled: label !== null && visible,
  });
}

/** Labels of one read, and the values of each: the most that the server takes. */
const HEADS = 12;
export const HEAD_VALUES = 3;
/** A list that is scrolled by asks for nothing on its way. */
const STILL_MS = 120;

export interface Heads {
  readonly of: ReadonlyMap<string, LabelHead>;
  /** What couldn't be read, asked again. */
  readonly retry: () => void;
  readonly failed: boolean;
}

/**
 * How many values each of `wanted` has, and the first ones, before a metric is chosen: for the rows on the screen, twelve at
 * a time and one read after the other.
 */
export function useHeads(
  s: PromScope,
  matchers: readonly PromMatcher[],
  wanted: readonly string[],
): Heads {
  const visible = useVisible();
  const about = keyOf(s, 'heads', canon(matchers)).join('|');
  const [state, setState] = useState<{
    readonly about: string;
    readonly of: ReadonlyMap<string, LabelHead>;
    readonly failed: boolean;
  }>({ about, of: new Map(), failed: false });
  const mine = state.about === about;
  const latest = useRef({ s, matchers });
  useEffect(() => {
    latest.current = { s, matchers };
  });
  const next = mine && state.failed ? [] : wanted.filter((l) => !mine || !state.of.has(l));
  const batch = visible ? next.slice(0, HEADS).join('\n') : '';
  useEffect(() => {
    if (batch === '') return undefined;
    const labels = batch.split('\n');
    const stop = new AbortController();
    const take = (heads: readonly LabelHead[] | null): void => {
      if (stop.signal.aborted) return;
      setState((old) => {
        const of = new Map(old.about === about ? old.of : []);
        for (const h of heads ?? []) of.set(h.name, h);
        // One that wasn't answered isn't asked for again and again.
        for (const name of heads === null ? [] : labels)
          if (!of.has(name))
            of.set(name, { name, distinct: 0, capped: false, items: [], failed: true });
        return { about, of, failed: heads === null };
      });
    };
    const t = setTimeout(() => {
      const { s: scope, matchers: ms } = latest.current;
      const { queryClient } = scope;
      const key = keyOf(scope, 'heads', canon(ms), batch);
      queryClient
        .query({
          ...KEEP,
          queryKey: key,
          queryFn: async () => {
            const p = await scope.api.promBrowse();
            const ask = { matchers: ms, labels, values: HEAD_VALUES, ...whenOf(scope) };
            return whenFree(
              stop.signal,
              () => !stop.signal.aborted,
              () => p.heads(scope.tenant, ask, stop.signal),
            );
          },
        })
        .then(take, () => {
          take(null);
        });
    }, STILL_MS);
    return () => {
      clearTimeout(t);
      stop.abort();
    };
  }, [batch, about]);
  const retry = useCallback(() => {
    setState((old) => ({ ...old, failed: false }));
  }, []);
  const of = mine ? state.of : NO_HEADS;
  const failed = mine && state.failed;
  return useMemo(() => ({ of, failed, retry }), [of, failed, retry]);
}
const NO_HEADS: ReadonlyMap<string, LabelHead> = new Map();
