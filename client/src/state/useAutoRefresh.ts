/**
 * Auto-refresh (IA-020): every `refresh` interval, unless off, calls `refreshNow()`. Ticks are
 * skipped while the document is hidden. The interval is cleared when the value changes or the shell
 * unmounts.
 *
 * A tick does not overlap the previous cycle: while any data query (`['data', …]`) or variable
 * list (`['varValues', …]`) is still fetching, the tick is deferred, not sent, so nothing in flight
 * is cancelled or superseded; the deferred tick goes once, as soon as the last of them settles.
 * The wait is capped at one interval: the next tick that finds the cycle still loading is forced
 * (a stalled request never stops the refresh), and the old cycle's requests are superseded as
 * before. Dev builds count deferred and forced ticks on `<html>` (`data-refresh-deferred`,
 * `data-refresh-forced`) and log each one.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { refreshMs, type RefreshInterval } from './contextSearch';

/** The query families a refresh cycle fetches. */
const CYCLE_KEYS = ['data', 'varValues'] as const;

/** The number of cycle queries still fetching. */
export function cycleLoads(qc: QueryClient): number {
  let n = 0;
  for (const k of CYCLE_KEYS) n += qc.isFetching({ queryKey: [k] });
  return n;
}

const noted = { deferred: 0, forced: 0 };

/** Dev builds: counts a deferred or forced tick on `<html>` and logs it. */
function note(kind: 'deferred' | 'forced', loads: number): void {
  if (!import.meta.env.DEV) return;
  noted[kind] += 1;
  const key = kind === 'deferred' ? 'refreshDeferred' : 'refreshForced';
  document.documentElement.dataset[key] = String(noted[kind]);
  console.info(`pulsus refresh: tick ${kind}, ${String(loads)} loads of the last cycle in flight`);
}

export function useAutoRefresh(refresh: RefreshInterval, refreshNow: () => void): void {
  const queryClient = useQueryClient();
  const latest = useRef(refreshNow);
  useEffect(() => {
    latest.current = refreshNow;
  }, [refreshNow]);
  useEffect(() => {
    const ms = refreshMs(refresh);
    if (ms === null) return;
    // Set while a deferred tick waits for the cycle to settle: ends the wait.
    let waiting: (() => void) | null = null;
    let disposed = false;
    const fire = (): void => {
      if (disposed || document.visibilityState === 'hidden') return;
      latest.current();
    };
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      const loads = cycleLoads(queryClient);
      if (waiting !== null) {
        // A whole interval and the cycle still loads: the tick goes (a stalled request).
        waiting();
        note('forced', loads);
        latest.current();
        return;
      }
      if (loads === 0) {
        latest.current();
        return;
      }
      note('deferred', loads);
      const unsubscribe = queryClient.getQueryCache().subscribe(() => {
        if (waiting === null || cycleLoads(queryClient) > 0) return;
        waiting();
        // Outside the cache's notification: the refresh cancels and invalidates queries.
        queueMicrotask(fire);
      });
      waiting = () => {
        unsubscribe();
        waiting = null;
      };
    }, ms);
    return () => {
      disposed = true;
      clearInterval(id);
      waiting?.();
    };
  }, [refresh, queryClient]);
}
