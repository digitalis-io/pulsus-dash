/**
 * The wall clock (T24 §5.3, T24-011; #199): one scheduler for every clock on the page. Each
 * subscriber gives a `due` function, the first wall time at which its text changes; the clock sets
 * one timeout at the earliest due, notifies the subscribers that are due, asks each of them for its
 * next due, and re-arms. While the page is hidden there is no timer; when it is visible again every
 * subscriber is notified and the timer re-armed. It runs on wall time (`Date.now`), never on the
 * board's refresh clock.
 */
import { useCallback, useRef, useSyncExternalStore } from 'react';

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface WallClock {
  now(): number;
  /** Calls `cb` at `due(now)` and again at each next due; the returned function unsubscribes. */
  subscribe(cb: () => void, due: (now: number) => number): () => void;
}

interface Sub {
  readonly cb: () => void;
  readonly due: (now: number) => number;
  next: number;
}

const BROWSER_TIMERS: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => {
    globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>);
  },
};

/**
 * A wall clock on `nowFn` and `timers`, paused while `doc` is hidden. With no `doc` (a worker, a
 * test) it never pauses.
 */
export function createWallClock(
  nowFn: () => number = Date.now,
  timers: Timers = BROWSER_TIMERS,
  doc?: Pick<Document, 'hidden' | 'addEventListener'>,
): WallClock {
  const subs = new Set<Sub>();
  let timer: unknown = null;
  let listening = false;
  const hidden = (): boolean => doc?.hidden === true;
  const disarm = (): void => {
    if (timer === null) return;
    timers.clearTimeout(timer);
    timer = null;
  };
  const arm = (): void => {
    disarm();
    if (subs.size === 0 || hidden()) return;
    let earliest = Infinity;
    for (const s of subs) earliest = Math.min(earliest, s.next);
    if (!Number.isFinite(earliest)) return;
    timer = timers.setTimeout(fire, Math.max(0, earliest - nowFn()));
  };
  const notify = (all: boolean): void => {
    const now = nowFn();
    for (const s of [...subs]) {
      if (!all && s.next > now) continue;
      s.next = s.due(now);
      s.cb();
    }
  };
  function fire(): void {
    timer = null;
    notify(false);
    arm();
  }
  const onVisibility = (): void => {
    if (hidden()) {
      disarm();
      return;
    }
    notify(true);
    arm();
  };
  return {
    now: nowFn,
    subscribe(cb, due) {
      if (doc !== undefined && !listening) {
        listening = true;
        doc.addEventListener('visibilitychange', onVisibility);
      }
      const s: Sub = { cb, due, next: due(nowFn()) };
      subs.add(s);
      arm();
      return () => {
        subs.delete(s);
        arm();
      };
    },
  };
}

/** The next whole `unitMs` after `now`: a minute clock's next minute. */
export const boundaryDue =
  (unitMs: number) =>
  (now: number): number =>
    now - (now % unitMs) + unitMs;

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** `a mod b` for b > 0, never negative. */
const mod = (a: number, b: number): number => ((a % b) + b) % b;

/**
 * The first wall time at which a countdown to `toMs` changes its text (T24-012): with r = to − now,
 * `now + (r mod u) + 1` for r ≥ 1 s (u = 1 h from a day, 1 min from a minute, else 1 s); `now + r`
 * below 1 s; after `to`, with e = −r, `now + u − (e mod u)` (u = 1 s below a minute, else 1 min).
 */
export function countdownDue(toMs: number): (now: number) => number {
  return (now) => {
    const r = toMs - now;
    if (r > 0) {
      if (r < SECOND) return now + r;
      const u = r >= DAY ? HOUR : r >= MINUTE ? MINUTE : SECOND;
      return now + mod(r, u) + 1;
    }
    const e = -r;
    const u = e >= MINUTE ? MINUTE : SECOND;
    return now + u - mod(e, u);
  };
}

/** The page's one wall clock. */
let shared: WallClock | null = null;

export function pageWallClock(): WallClock {
  shared ??= createWallClock(
    () => Date.now(),
    BROWSER_TIMERS,
    typeof document === 'undefined' ? undefined : document,
  );
  return shared;
}

/**
 * The wall time, re-read at each `due` of the page's one wall clock (T24-011). `due` should be
 * stable (memoised), or the subscription is renewed on every render.
 */
export function useWallClock(due: (now: number) => number): number {
  const clock = pageWallClock();
  const shown = useRef<number | null>(null);
  const subscribe = useCallback(
    (notify: () => void) =>
      clock.subscribe(() => {
        shown.current = clock.now();
        notify();
      }, due),
    [clock, due],
  );
  const snapshot = (): number => {
    shown.current ??= clock.now();
    return shown.current;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
