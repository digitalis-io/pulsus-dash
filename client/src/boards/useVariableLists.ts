/**
 * The value lists of a board's variables and their states (plan #289 §4.3, SRF-017): a custom
 * variable's values, sorted, without a request; a query variable's from `POST /variables/values`
 * (one TanStack query each, `['varValues', tenant, uid, name, lang, text, varsJson, range, fromMs,
 * toMs]`, `range` being `load` or the time range's generation, expressions and zone),
 * fetched in spec order: a key exists only once the variables its query references are ready, so a
 * dependent fetches after them and again whenever their values change. `refresh: load` keeps the
 * window of the first ready render; `timeChange` takes the window again on every change of the
 * time range (`from`, `to` or the zone; a return to an earlier range too), not on an auto-refresh
 * tick or Refresh now, which move a relative window without changing the range. A new key or an unmount aborts the request in flight
 * (TanStack cancels an unused query whose signal was read).
 *
 * While a list loads again for a new window only, the variable keeps the list it had (the newest
 * settled list of the same query and inputs), so its value, and every panel that sends it, stay as
 * they are; when the new list comes in with the same content, the states keep their identity.
 *
 * A list that is refused because the tenant's queries are at their limit (429) is asked for again
 * (`whenFree`, #826) and is loading until then, so what needs it shows Loading.
 */
import { useQueries, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import type { BoardVariable, VariableValues, VarValue } from '../api/types';
import { useApi } from '../app/providers';
import { isShown } from '../data/isShown';
import { withTimeout } from '../data/requestTimeout';
import { whenFree } from '../data/whenFree';
import { useTimeContext } from '../state/useTimeContext';
import {
  customList,
  dependencyBlock,
  resolveVariables,
  sortValues,
  type VariableList,
  type VarState,
} from './resolveVariables';
import { panelVars, referencedVariables } from './variableRefs';
import { useWideUses } from './wideLoader';

export interface VariableListsInput {
  readonly tenant: string;
  readonly uid: string;
  readonly defs: readonly BoardVariable[];
  readonly address: ReadonlyMap<string, readonly string[]>;
  /** Names the board references and does not define (legacy strings). */
  readonly legacy?: readonly string[];
  readonly timeReady: boolean;
}

export interface VariableLists {
  readonly states: ReadonlyMap<string, VarState>;
  readonly lists: ReadonlyMap<string, VariableList>;
  /** Fetches a variable's list again (Retry). */
  readonly retry: (name: string) => void;
}

/** The limit of one list (plan #289 §4.3). */
export const LIST_LIMIT = 1000;
const NO_NAMES: readonly string[] = Object.freeze([]);

interface Window {
  readonly fromMs: number;
  readonly toMs: number;
}

/** What renders the board when a list's query changes. */
const NOTIFY: ('status' | 'data' | 'errorUpdatedAt')[] = ['status', 'data', 'errorUpdatedAt'];

/**
 * The key's time members (the last three: the time range's generation, from and to): a list of
 * another time range is the same list's.
 */
const WINDOW_MEMBERS = 3;

/**
 * The newest settled list of `key`'s query and inputs at another window, or null: what the variable
 * keeps while `key` loads.
 */
function previousList(qc: QueryClient, key: QueryKey): VariableValues | null {
  const prefix = key.slice(0, key.length - WINDOW_MEMBERS);
  let best: { at: number; data: VariableValues } | null = null;
  for (const q of qc.getQueryCache().findAll({ queryKey: prefix })) {
    if (q.queryKey.length !== key.length || q.state.status !== 'success') continue;
    const data = q.state.data as VariableValues | undefined;
    if (data === undefined) continue;
    if (best === null || q.state.dataUpdatedAt > best.at)
      best = { at: q.state.dataUpdatedAt, data };
  }
  return best?.data ?? null;
}

export function useVariableLists(i: VariableListsInput): VariableLists {
  const api = useApi();
  const queryClient = useQueryClient();
  const { window, search, timeZone, zoneParam } = useTimeContext();
  const { tenant, uid, defs, address, timeReady } = i;
  const legacy = i.legacy ?? NO_NAMES;

  // The window of `refresh: load`: the one of the first ready render of this board.
  const [load, setLoad] = useState<{ uid: string; w: Window } | null>(null);
  if (timeReady && load?.uid !== uid) {
    setLoad({ uid, w: { fromMs: window.fromMs, toMs: window.toMs } });
  }
  const loadWindow = load?.uid === uid ? load.w : null;
  // The window of `timeChange`: the one of the first ready render of each time range. A refresh
  // tick moves a relative window under the same range: the lists keep theirs.
  // Each change of the range (its expressions, relative or absolute, and the zone) takes a new
  // generation, in the key: a return to an earlier range or a zone change that resolves to the same
  // milliseconds fetches again rather than reusing a list cached for good.
  const range = `${uid}|${search.from}|${search.to}|${timeZone}|${zoneParam ?? ''}`;
  const [ranged, setRanged] = useState<{ range: string; w: Window; gen: number } | null>(null);
  if (timeReady && ranged?.range !== range) {
    setRanged({
      range,
      w: { fromMs: window.fromMs, toMs: window.toMs },
      gen: (ranged?.gen ?? 0) + 1,
    });
  }
  const rangeWindow = ranged?.range === range ? ranged.w : window;
  const rangeGen = `${String(ranged?.range === range ? ranged.gen : 0)}|${range}`;

  // A list that can't be sent may be every value of the label in another variable's query: checked there.
  const [wideNeeded, setWideNeeded] = useState(false);
  const wide = useWideUses(wideNeeded);

  // The keys in spec order: each from the states of the variables before it, read from the cache.
  const plan = (() => {
    const lists = new Map<string, VariableList>();
    const keys = new Map<string, QueryKey>();
    let needsWide = false;
    const configs: {
      queryKey: QueryKey;
      queryFn: (c: { signal: AbortSignal }) => Promise<VariableValues>;
    }[] = [];
    for (let k = 0; k < defs.length; k++) {
      const def = defs[k];
      if (def === undefined) continue;
      if (def.kind === 'custom') {
        lists.set(def.name, customList(def));
        continue;
      }
      if (def.kind !== 'query' || def.query === undefined || !timeReady) continue;
      // Step 0 of §4.2: no key while a referenced variable is not ready.
      // The earlier variables and the names the board does not define (their URL values).
      const before = resolveVariables(defs.slice(0, k), address, lists, legacy, wide);
      needsWide ||= referencedVariables(def.query.text).some((n) => {
        const st = before.get(n);
        return st?.kind === 'ready' && st.wide !== undefined;
      });
      if (dependencyBlock(def, before, wide) !== null) continue;
      const ready = new Map<string, VarValue>();
      for (const [n, st] of before) if (st.kind === 'ready') ready.set(n, st.value);
      const sent = panelVars(def.query.text, ready);
      const onLoad = def.refresh === 'load' && loadWindow !== null;
      const w = onLoad ? loadWindow : rangeWindow;
      const lang = def.query.lang;
      const text = def.query.text;
      const queryKey: QueryKey = [
        'varValues',
        tenant,
        uid,
        def.name,
        lang,
        text,
        JSON.stringify(sent),
        onLoad ? 'load' : rangeGen,
        w.fromMs,
        w.toMs,
      ];
      keys.set(def.name, queryKey);
      configs.push({
        queryKey,
        // Each try is bounded (`withTimeout`): a stalled request settles as a `timeout` error. A
        // refused one is sent again while the board shows this list (#826).
        queryFn: ({ signal }) =>
          whenFree(
            signal,
            () => isShown(queryClient, queryKey),
            () =>
              withTimeout(signal, (s) =>
                api.variableValues(
                  tenant,
                  {
                    lang,
                    query: text,
                    fromMs: w.fromMs,
                    toMs: w.toMs,
                    vars: Object.fromEntries(sent),
                    limit: LIST_LIMIT,
                  },
                  s,
                ),
              ),
          ),
      });
      const st = queryClient.getQueryState<VariableValues>(queryKey);
      const data =
        st?.status === 'success'
          ? (st.data ?? null)
          : st?.status === 'error'
            ? null
            : previousList(queryClient, queryKey);
      lists.set(
        def.name,
        data !== null
          ? {
              status: 'ready',
              values: sortValues(data.values, def.sort),
              truncated: data.truncated,
            }
          : st?.status === 'error'
            ? { status: 'failed', error: st.error }
            : { status: 'loading' },
      );
    }
    return { lists, keys, configs, needsWide };
  })();
  if (plan.needsWide && !wideNeeded) setWideNeeded(true);

  // Subscribes to every key (a fetch, and a render when one settles with new content or a new
  // error; the same list again, structurally shared, renders nothing); the states above read the
  // same cache entries.
  const results = useQueries({
    queries: plan.configs.map((c) => ({
      ...c,
      staleTime: Infinity,
      retry: false,
      notifyOnChangeProps: NOTIFY,
    })),
  });
  // A new error of a failed list counts; a new answer only by its content.
  const settled = results.map((r) => String(r.errorUpdatedAt));
  // The lists kept while their content is the same, so the states (and every panel) keep theirs.
  const sig = JSON.stringify([[...plan.lists], settled]);
  const [kept, setKept] = useState({ sig, lists: plan.lists });
  if (kept.sig !== sig) setKept({ sig, lists: plan.lists });
  const lists = kept.sig === sig ? kept.lists : plan.lists;
  const states = useMemo(
    () => resolveVariables(defs, address, lists, legacy, wide),
    [defs, address, lists, legacy, wide],
  );

  const keys = plan.keys;
  const retry = useCallback(
    (name: string): void => {
      const key = keys.get(name);
      if (key !== undefined) void queryClient.refetchQueries({ queryKey: key, exact: true });
    },
    [keys, queryClient],
  );
  return { states, lists, retry };
}
