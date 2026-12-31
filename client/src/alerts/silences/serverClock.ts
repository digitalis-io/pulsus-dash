/**
 * The server's clock: it decides what is silenced, so times left and "now" on these screens go by it, not by a browser's clock that is
 * wrong. Each list of silences brings it.
 */
import { useSyncExternalStore } from 'react';
import type { Clock } from '../../state/clock';

/** Less than this is the way of an answer and the whole seconds of its header, not a wrong clock. */
const SLACK = 5_000;
/** What the browser's clock is ahead of the server's, ms. */
let ahead = 0;
const watchers = new Set<() => void>();

/** `server`: the time of the server in an answer that came in at `browser`. */
export function noteServerTime(server: number, browser: number): void {
  const off = browser - server;
  const next = Math.abs(off) < SLACK ? 0 : off;
  // The same clock, measured again.
  if (Math.abs(next - ahead) < SLACK && next !== 0) return;
  if (next === ahead) return;
  ahead = next;
  for (const w of watchers) w();
}

const subscribe = (w: () => void): (() => void) => {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};

export const useAhead = (): number => useSyncExternalStore(subscribe, () => ahead);
export const serverNow = (clock: Clock): number => clock.now() - ahead;
