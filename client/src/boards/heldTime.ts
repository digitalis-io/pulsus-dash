/**
 * A board panel's time (refresh churn): the window, clock anchor and refresh epoch its run uses.
 * They follow the board's, except across an auto-refresh tick that finds the panel with a request
 * in flight: the panel keeps its time, so the tick neither cancels nor supersedes that request,
 * which lands and shows; the panel takes the board's time at the next tick that finds it idle.
 * A change of the time range or the zone, and Refresh now (`manualEpoch`), always apply at once.
 * Dev builds count the skipped panels on `<html>` (`data-refresh-skipped`).
 */
import { useIsFetching } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTimeContext } from '../state/useTimeContext';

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

/** The time of the panel `panelId` of `tenant` (its queries are `['data', 'panel', tenant, id, …]`). */
export function usePanelTime(tenant: string, panelId: string): PanelTime {
  const t = useTimeContext();
  const busy = useIsFetching({ queryKey: ['data', 'panel', tenant, panelId] }) > 0;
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
