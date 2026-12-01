/**
 * Auto-refresh (IA-020): every `refresh` interval, unless off, calls `refreshTick()`. Ticks are
 * skipped while the document is hidden. The interval is cleared when the value changes or the shell
 * unmounts.
 *
 * A tick never cancels or supersedes a request in flight: `refreshTick` cancels nothing, and a
 * panel whose request is still running keeps its time until it lands (`boards/heldTime.ts`), while
 * every idle panel refreshes on schedule. A stalled request is bounded by the client's request
 * timeout (`data/requestTimeout.ts`), so it settles as an error and the next tick runs it again.
 */
import { useEffect, useRef } from 'react';
import { refreshMs, type RefreshInterval } from './contextSearch';

export function useAutoRefresh(refresh: RefreshInterval, refreshTick: () => void): void {
  const latest = useRef(refreshTick);
  useEffect(() => {
    latest.current = refreshTick;
  }, [refreshTick]);
  useEffect(() => {
    const ms = refreshMs(refresh);
    if (ms === null) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      latest.current();
    }, ms);
    return () => {
      clearInterval(id);
    };
  }, [refresh]);
}
