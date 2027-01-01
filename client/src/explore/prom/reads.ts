/**
 * The reads of the PromQL page's lists (T07-036, T07-037): one key for each question, kept for as long as the server keeps
 * it, behind the page's gate. An auto-refresh asks none of them again: the key has the range as written, not its times.
 */
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { Api } from '../../api/Api';
import type { ListedName, ListsApi } from '../../api/lists';
import type { PromBrowseApi } from '../../api/promBrowse';
import type { LabelFilter } from '../../api/types';
import { whenFree } from '../../data/whenFree';
import { useVisible } from '../lists/rest';
import { askList, KEEP, keyOf, soonest, type ListAsk, type ListScope } from '../lists/useList';
import { useLooked } from '../lists/useLooked';
import { withOwn, type ReadGate } from '../query/readGate';
import { canon, type FactNeed, type FactStore, type FacetsNeed, type PairingNeed } from './facts';
import { bookOf, metricOf, type Metric, type Metrics } from './metrics';
import { pickLabels, pickMetrics } from './lists';
import { alikeOf, familyOf, longestOf } from './names';
import type { Previews } from './usePreviews';

/** Where the reads are asked, and what about. */
export interface PromScope extends ListScope {
  readonly api: Api;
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
        // What is known already isn't kept waiting by what takes its time; numbers come after the lists.
        names: (tenant, ask, signal) =>
          gate.run(
            ask.wait === false ? 1 : ask.only !== undefined ? 4 : ask.what === 'metrics' ? 2 : 3,
            signal,
            () => p.names(tenant, ask, signal),
          ),
        values: (tenant, ask, signal) =>
          gate.run(ask.wait === false ? 1 : ask.only !== undefined ? 4 : 2, signal, () =>
            p.values(tenant, ask, signal),
          ),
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

const factKey = (s: PromScope, what: string, ...more: readonly unknown[]) =>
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

/** The lists of a page. Whatever metrics they show go into the book. */
export const listsOf =
  (api: Api, about: Parameters<typeof bookOf>[0]) => async (): Promise<ListsApi> => {
    const p = await api.promBrowse();
    return {
      names: async (tenant, ask, signal) => {
        const page = await p.names(tenant, ask, signal);
        if (ask.what === 'metrics') {
          const book = bookOf(about);
          // A type that is missing, or wasn't waited for, isn't one that nobody knows.
          const isOpen = (x: ListedName) =>
            page.missing.includes('types') || (ask.wait === false && x.type === 'unknown');
          book.put(page.items.filter(isOpen), [], false);
          const isAnswered =
            ask.wait !== false && page.listed === 'all' && !page.missing.includes('types');
          book.put(
            page.items.filter((x) => !isOpen(x)),
            isAnswered ? ask.only : [],
          );
        }
        return page;
      },
      values: (tenant, ask, signal) => p.values(tenant, ask, signal),
    };
  };

/** Of the page's filters and range: one metric by its name, into the book. */
const metricQuery = (s: PromScope, name: string) =>
  queryOptions({
    ...KEEP,
    queryKey: factKey(s, 'metric', name),
    queryFn: async ({ signal }) => {
      const r = await askList(
        s,
        { kind: 'metrics', matchers: [], filters: [] },
        { only: [name] },
        signal,
      );
      return { isOpen: r.listed === 'some' || r.missing.includes('types'), retryAt: r.retryAt };
    },
    refetchInterval: ({ state: { data } }) =>
      data?.isOpen === true && data.retryAt !== undefined ? soonest(data.retryAt) : false,
  });

export function facetsQuery(s: PromScope, ask: FacetsNeed) {
  const { metric, matchers, label = '', contains = '', only = [], limit = 0 } = ask;
  const key = factKey(
    s,
    'facets',
    metric,
    canon(matchers),
    label,
    contains,
    only.join('\n'),
    limit,
  );
  return read(s, key, async (p, signal) => {
    const f = await p.facets(s.tenant, { ...ask, ...whenOf(s) }, signal);
    s.facts.put(ask, f);
    return f;
  });
}

export function pairingQuery(s: PromScope, ask: PairingNeed) {
  const key = factKey(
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
    n.kind === 'metric'
      ? // The book doesn't have it, whatever was answered before.
        s.queryClient.query({ ...metricQuery(s, n.name), staleTime: 0 })
      : n.kind === 'facets'
        ? // The store had none, or an old one, whatever is kept here.
          s.queryClient.query({ ...facetsQuery(s, n.ask), staleTime: 0 })
        : s.queryClient.query({ ...pairingQuery(s, n.ask), staleTime: 0 });
  const unique = [...new Map(needs.map((n) => [JSON.stringify(n), n])).values()];
  const done = await Promise.allSettled(unique.map(read));
  return done.every((d) => d.status === 'fulfilled');
}

// Hooks.

/** The metrics as far as they have been seen. */
export function useMetricsNow(s: PromScope): Metrics {
  const book = bookOf(s);
  return useSyncExternalStore(book.subscribe, book.now);
}

/** Looks up the metrics of the texts that no list has shown. */
export function useNamed(s: PromScope, names: readonly string[]): void {
  const visible = useVisible();
  const metrics = useMetricsNow(s);
  useQueries({
    queries: names.map((name) => ({
      ...metricQuery(s, name),
      enabled: visible && !metrics.knows(name),
    })),
  });
}

export const EVERY_METRIC = { kind: 'metrics', matchers: [], filters: [] } as const;
/** Every metric there is, whatever the filters are, with what is typed. */
export const useAnyMetric = (s: ListScope, words: string, enabled: boolean) =>
  useLooked(s, EVERY_METRIC, {
    ...{ words, enabled, pick: pickMetrics },
    ...{ term: longestOf, alike: alikeOf },
  });

export const EVERY_LABEL = { kind: 'labels', matchers: [], filters: [] } as const;
/** The same of labels. */
export const useAnyLabel = (s: ListScope, words: string, enabled: boolean) =>
  useLooked(s, EVERY_LABEL, { words, enabled, pick: pickLabels, term: longestOf });

/** The metrics with names like one, which the server tells from what it has at hand. */
export function useFamily(s: PromScope, ask: ListAsk, name: string | null): readonly Metric[] {
  const visible = useVisible();
  const { data } = useQuery({
    ...KEEP,
    queryKey: keyOf(s, 'family', ask, name),
    enabled: visible && name !== null,
    queryFn: async ({ signal }) => {
      const words = (name ?? '').split('_');
      const start = (n: number) => `${words.slice(0, n).join('_')}_`;
      const of = async (n: number) => {
        const r = await askList(s, ask, { find: start(n), limit: 200, wait: false }, signal);
        const items = r.items as readonly ListedName[];
        const kin = familyOf(
          name ?? '',
          items.map((x) => x.name),
        );
        return { isWhole: r.next === undefined, kin: items.filter((x) => kin.includes(x.name)) };
      };
      if (words.length < 3) return [];
      const all = await of(2);
      if (all.isWhole) return all.kin.map(metricOf);
      // Too many begin like that: the longest beginning first.
      for (let n = words.length - 1; n > 2; n--) {
        const { kin } = await of(n);
        if (kin.length > 0) return kin.map(metricOf);
      }
      return all.kin.map(metricOf);
    },
  });
  return data ?? NO_KIN;
}
/** Names of one request. */
const MOST_ONLY = 20;
export interface Fits {
  readonly of: ReadonlyMap<string, boolean>;
  /** Some couldn't be looked up, and won't be by themselves. */
  readonly failed: boolean;
  readonly retry: () => void;
}
/** Whether each of these metrics fits `ask`, which the server tells from the list that it has; null: nobody is asked. */
export function useFits(s: PromScope, ask: ListAsk | null, of: readonly Metric[]): Fits {
  const visible = useVisible();
  const names = ask === null ? [] : of.map((m) => m.name);
  const parts = Array.from({ length: Math.ceil(names.length / MOST_ONLY) }, (_, i) =>
    names.slice(i * MOST_ONLY, (i + 1) * MOST_ONLY),
  );
  return useQueries({
    queries: parts.map((only) => ({
      ...KEEP,
      queryKey: keyOf(s, 'fits', ask, only.join('\n')),
      enabled: visible && ask !== null,
      queryFn: async ({ signal }: { readonly signal: AbortSignal }) => {
        const r = await askList(
          s,
          { kind: 'metrics', matchers: [], filters: [], ...ask },
          { only },
          signal,
        );
        const has = new Set((r.items as readonly ListedName[]).map((x) => x.name));
        const isWhole = r.listed === 'all';
        const again = r.retryAt ?? (r.reason === 'reading' ? 0 : null);
        return {
          of: only.flatMap((n) => (isWhole || has.has(n) ? [[n, has.has(n)] as const] : [])),
          again: isWhole ? null : again,
          isLost: !isWhole && again === null,
        };
      },
      refetchInterval: ({
        state: { data },
      }: {
        readonly state: { readonly data: Told | undefined };
      }) => (data?.again == null ? (false as const) : soonest(data.again)),
    })),
    combine: allFits,
  });
}
interface Told {
  readonly of: readonly (readonly [string, boolean])[];
  /** When the source wants to be asked again; null: it doesn't say. */
  readonly again: number | null;
  readonly isLost: boolean;
}
const allFits = (
  all: readonly {
    readonly data: Told | undefined;
    readonly isError: boolean;
    readonly refetch: () => unknown;
  }[],
): Fits => {
  const isLost = (q: (typeof all)[number]) => q.isError || q.data?.isLost === true;
  return {
    of: new Map(all.flatMap((q) => q.data?.of ?? [])),
    failed: all.some(isLost),
    retry: () => {
      for (const q of all) if (isLost(q)) void q.refetch();
    },
  };
};

const NO_KIN: readonly Metric[] = Object.freeze([]);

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
    ...read(s, factKey(s, 'lenders', metric, canon(matchers)), (p, signal) =>
      p.lenders(s.tenant, { metric, matchers, ...whenOf(s) }, signal),
    ),
    enabled: ask !== null && visible,
  });
}
