/**
 * The time Context as React state: the URL search, read through `contextSearch.ts`, resolved
 * against the clock anchor in the browser zone (IA-002, IA-022, T03-014). Header controls, pages
 * and the window keys all use this one hook, so they always show the same window.
 */
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { createClock, type Clock } from './clock';
import { contextReducer, type ContextAction } from './contextReducer';
import {
  contextSearchString,
  readContextSearch,
  type ContextSearch,
  type SearchParamPair,
} from './contextSearch';
import { resolveTimeString } from './timeExpr';
import { useTimeZone } from './timeZone';
import { withZoneParam, zoneParam } from './zoneParam';
import { inFlight } from '../data/inFlight';

export const ClockContext = createContext<Clock>(createClock());

export function useClock(): Clock {
  return useContext(ClockContext);
}

export interface TimeContext {
  search: ContextSearch;
  rest: readonly SearchParamPair[];
  window: { fromMs: number; toMs: number };
  timeZone: string;
  anchorMs: number;
  dispatch: (a: ContextAction, o?: { replace?: boolean }) => void;
  /** Refresh now (the user's): the anchor and the refresh epoch move; everything held refetches. */
  refreshNow: () => void;
  /**
   * An auto-refresh tick: the anchor moves; the epoch moves only when the window does not, so a
   * relative tick reuses what is still fresh (the range store refetches only the head).
   */
  refreshTick: () => void;
  /** `useSyncExternalStore(clock.subscribe, clock.epoch)`. */
  refreshEpoch: number;
  /** `clock.manual()`: the count of Refresh now (a panel never holds its time over one). */
  manualEpoch: number;
  /** The URL's zone (`tz`, #294), or null for the browser's. */
  zoneParam: string | null;
  /** Sets the session's zone in the URL, or removes it (null: the browser's). */
  setZone: (zone: string | null) => void;
}

/**
 * The part of an entry's state that a change of its range keeps: how many entries back its list is
 * (`list`, the page of an alert, #792). Anything else was meant for the first visit alone.
 */
function fromList(state: unknown, step: boolean): { readonly list: number } | null {
  const list = (state as { readonly list?: unknown } | null)?.list;
  return typeof list === 'number' ? { list: list + (step ? 1 : 0) } : null;
}

export function useTimeContext(): TimeContext {
  const [params] = useSearchParams();
  const clock = useClock();
  const timeZone = useTimeZone();
  const anchorMs = useSyncExternalStore(clock.subscribe, clock.anchor);
  const refreshEpoch = useSyncExternalStore(clock.subscribe, clock.epoch);
  const manualEpoch = useSyncExternalStore(clock.subscribe, clock.manual);
  const navigate = useNavigate();
  const { pathname, state } = useLocation() as { pathname: string; state: unknown };
  const queryClient = useQueryClient();

  const { search, rest } = useMemo(
    () => readContextSearch(params, { nowMs: anchorMs, timeZone }),
    [params, anchorMs, timeZone],
  );

  const window = useMemo(
    () => ({
      fromMs: resolveTimeString(search.from, anchorMs, timeZone),
      toMs: resolveTimeString(search.to, anchorMs, timeZone),
    }),
    [search, anchorMs, timeZone],
  );

  const dispatch = useCallback(
    (a: ContextAction, o?: { replace?: boolean }) => {
      const next = contextReducer(search, a, { nowMs: clock.anchor(), timeZone });
      if (next === search) return;
      if (next.from !== search.from || next.to !== search.to) clock.tick();
      // What a message's link had to say (`app/alertLinks.ts`) was about the range before.
      const kept = rest.filter(([k]) => k !== 'link');
      void navigate(
        { pathname, search: contextSearchString(next, kept) },
        { replace: o?.replace ?? false, state: fromList(state, o?.replace !== true) },
      );
    },
    [search, rest, clock, timeZone, navigate, pathname, state],
  );

  // Refresh now and each auto-refresh tick (plan #64 §3.9, #101). Rule: every `['data', …]` key
  // includes the resolved window. When the tick moves the window (a relative range), every key is
  // new and the observers fetch them: no cancel, so no old key restarts. When it does not (an
  // absolute range, or `now/d`), the keys are the same: the requests in flight, first fetches
  // included, are cancelled (`invalidateQueries` alone would reuse a first fetch), then the active
  // queries rerun and the rest are marked to refetch when they are next observed. `cancelQueries`
  // aborts synchronously, so no `await` is needed before the new fetch. Then too, the refresh epoch
  // moves (plan #66 Part C §3.3). Refresh now (the user's) always moves it, a moved window included
  // (`refreshedManually`), and cancels and refetches every `['data']` query, so every held bucket
  // (the visible run, the flanks and the ladder) is fetched again. An auto-refresh tick moves the
  // epoch only when the window does not move, and never cancels: it invalidates the queries that are
  // not fetching, and a panel with a request in flight keeps its time until that lands (`heldTime`).
  const refresh = useCallback(
    (manual: boolean) => {
      clock.tick();
      const a = clock.anchor();
      const moved =
        resolveTimeString(search.from, a, timeZone) !== window.fromMs ||
        resolveTimeString(search.to, a, timeZone) !== window.toMs;
      if (manual) {
        clock.refreshedManually();
        if (moved) return;
        void queryClient.cancelQueries({ queryKey: ['data'] });
        void queryClient.invalidateQueries({ queryKey: ['data'] });
        return;
      }
      if (moved) return;
      clock.refreshed();
      // No query of a busy panel (any of its queries, `['data', 'panel', tenant, id, …]`, still
      // fetching: a multi-query panel's slots refresh together, never mixing cycles), and not a
      // panel run of another window (`[…, fromMs, toMs, baselineMs]`): a panel that kept its time
      // over an earlier tick takes this one's on its next render. A value whose refused comparison
      // only waits to be asked for again is not in flight (`inFlight`): both are asked for anew.
      const panelOf = (k: readonly unknown[]): string | null =>
        k[1] === 'panel' ? JSON.stringify([k[2], k[3]]) : null;
      const busy = new Set<string>();
      for (const q of queryClient.getQueryCache().findAll({ queryKey: ['data', 'panel'] })) {
        const p = panelOf(q.queryKey);
        if (p !== null && inFlight(q)) busy.add(p);
      }
      void queryClient.invalidateQueries({
        queryKey: ['data'],
        predicate: (q) => {
          if (inFlight(q)) return false;
          const p = panelOf(q.queryKey);
          if (p === null) return true;
          if (busy.has(p)) return false;
          return (
            q.queryKey.length !== 12 ||
            (q.queryKey[9] === window.fromMs && q.queryKey[10] === window.toMs)
          );
        },
      });
    },
    [clock, queryClient, search, timeZone, window],
  );
  const refreshNow = useCallback(() => {
    refresh(true);
  }, [refresh]);
  const refreshTick = useCallback(() => {
    refresh(false);
  }, [refresh]);

  const urlZone = zoneParam(params);
  const setZone = useCallback(
    (zone: string | null) => {
      if (zone === urlZone) return;
      void navigate(
        { pathname, search: contextSearchString(search, withZoneParam(rest, zone)) },
        { state: fromList(state, true) },
      );
    },
    [urlZone, navigate, pathname, search, rest, state],
  );

  return {
    search,
    rest,
    window,
    timeZone,
    anchorMs,
    dispatch,
    refreshNow,
    refreshTick,
    refreshEpoch,
    manualEpoch,
    zoneParam: urlZone,
    setZone,
  };
}
