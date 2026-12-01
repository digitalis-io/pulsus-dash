/**
 * A board panel's time (refresh churn): the window, clock anchor and refresh epoch its run uses.
 * They follow the board's, except across an auto-refresh tick that finds the panel with a request
 * in flight: the panel keeps its time, so the tick neither cancels nor supersedes that request,
 * which lands and shows; the panel takes the board's time at the next tick that finds it idle.
 * A log stream page in flight (the `LogPager`, outside TanStack) counts too (`report`).
 * A change of the time range or the zone, and Refresh now (`manualEpoch`), always apply at once.
 * Dev builds count the skipped panels on `<html>` (`data-refresh-skipped`).
 */
import type { QueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { useTimeContext } from '../state/useTimeContext';
import { BoardRunContext, type BusyPanels } from './boardRunContext';

export interface PanelTime {
  readonly window: { readonly fromMs: number; readonly toMs: number };
  readonly anchorMs: number;
  readonly refreshEpoch: number;
}

interface Held extends PanelTime {
  /** The range, zone and Refresh now count the time was taken under. */
  readonly range: string;
  /** The board time last seen (`fromMs:toMs:anchor:epoch`). */
  readonly seen: string;
  /** Ticks skipped so far. */
  readonly skips: number;
  /**
   * A request of the panel was in flight at the last render: what a tick finds. (A refetch the tick
   * itself starts, an invalidated idle query, is not a request in flight.)
   */
  readonly busy: boolean;
}

let skipped = 0;

/**
 * Which panels of `tenant` have a request in flight (`['data', 'panel', tenant, id, …]` fetching):
 * one query cache subscription for the whole board, started by the first panel that subscribes;
 * each cache event recomputes only its panel and notifies only that panel's listeners.
 */
export function createBusyPanels(
  qc: QueryClient,
  tenant: string,
): BusyPanels & { dispose(): void } {
  const cache = qc.getQueryCache();
  const state = new Map<string, boolean>();
  /** Requests outside TanStack in flight (log stream pages), by panel: their owners. */
  const external = new Map<string, Set<string>>();
  const listeners = new Map<string, Set<() => void>>();
  let unsubscribe: (() => void) | null = null;
  const compute = (id: string): boolean =>
    (external.get(id)?.size ?? 0) > 0 ||
    cache
      .findAll({ queryKey: ['data', 'panel', tenant, id] })
      .some((q) => q.state.fetchStatus === 'fetching');
  const update = (id: string): void => {
    const ls = listeners.get(id);
    if (ls === undefined) return;
    const b = compute(id);
    if (state.get(id) === b) return;
    state.set(id, b);
    for (const cb of [...ls]) cb();
  };
  const start = (): void => {
    if (unsubscribe !== null) return;
    unsubscribe = cache.subscribe((e) => {
      const k: readonly unknown[] = (e.query as { queryKey: readonly unknown[] }).queryKey;
      if (k[0] !== 'data' || k[1] !== 'panel' || k[2] !== tenant || typeof k[3] !== 'string')
        return;
      update(k[3]);
    });
  };
  return {
    busy: (id) => state.get(id) ?? compute(id),
    subscribe(id, cb) {
      start();
      let ls = listeners.get(id);
      if (ls === undefined) {
        ls = new Set();
        listeners.set(id, ls);
        state.set(id, compute(id));
      }
      ls.add(cb);
      return () => {
        ls.delete(cb);
        if (ls.size > 0) return;
        listeners.delete(id);
        state.delete(id);
      };
    },
    report(id, owner, inFlight) {
      let owners = external.get(id);
      if (inFlight) {
        if (owners === undefined) {
          owners = new Set();
          external.set(id, owners);
        }
        owners.add(owner);
      } else {
        owners?.delete(owner);
        if (owners?.size === 0) external.delete(id);
      }
      update(id);
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = null;
      listeners.clear();
      state.clear();
      external.clear();
    },
  };
}

/** The time of the board panel `panelId` (its queries are `['data', 'panel', tenant, id, …]`). */
export function usePanelTime(panelId: string): PanelTime {
  const t = useTimeContext();
  const { busy: panels } = useContext(BoardRunContext);
  const busy = useSyncExternalStore(
    (cb) => panels.subscribe(panelId, cb),
    () => panels.busy(panelId),
  );
  const range = `${t.search.from}|${t.search.to}|${t.timeZone}|${t.zoneParam ?? ''}|${String(t.manualEpoch)}`;
  const seen = `${String(t.window.fromMs)}:${String(t.window.toMs)}:${String(t.anchorMs)}:${String(t.refreshEpoch)}`;
  const now = (skips: number): Held => ({
    window: t.window,
    anchorMs: t.anchorMs,
    refreshEpoch: t.refreshEpoch,
    range,
    seen,
    skips,
    busy,
  });
  const [held, setHeld] = useState<Held>(() => now(0));
  let cur = held;
  if (held.seen !== seen || held.range !== range) {
    // A tick (the same range, no Refresh now) over a request in flight: keep the time.
    cur =
      held.busy && held.range === range
        ? { ...held, seen, skips: held.skips + 1, busy }
        : now(held.skips);
    setHeld(cur);
  } else if (held.busy !== busy) {
    cur = { ...held, busy };
    setHeld(cur);
  }
  const { skips } = cur;
  useEffect(() => {
    if (skips === 0 || !import.meta.env.DEV) return;
    skipped += 1;
    document.documentElement.dataset['refreshSkipped'] = String(skipped);
    console.info(`pulsus refresh: panel ${panelId} skipped a tick, its request in flight`);
  }, [skips, panelId]);
  return cur;
}
