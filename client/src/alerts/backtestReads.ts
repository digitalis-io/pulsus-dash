/**
 * The reads of a backtest (#814, ADR-0087; T16 §4.5.1). PulsusDB picks the rollup level by a
 * request's length, and the evaluator's instant queries read raw samples. So every request of a
 * simulation has one length, short enough for 60 s blocks by PulsusDB's documented defaults, and a
 * pad of points after it that are dropped: the end of a request cuts its last block off. At most
 * three reads of an Api run at a time, whatever they are for.
 */
import type { Api } from '../api/Api';
import { ApiError } from '../api/types';

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export interface BacktestWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** The longest window read in short requests; a longer one takes fewer, longer ones. */
const FINE_WINDOW_MS = 7 * DAY_MS;
/** What a request keeps, at most: up to 7 days, and above. Both under the 24 h of 12 min blocks. */
const FINE_KEEP_MS = 6 * HOUR_MS;
const LONG_KEEP_MS = 23 * HOUR_MS;
/** What the pad covers: one block of the next level (12 min). */
const PAD_MS = 12 * MIN_MS;

/** A window over 7 days, whose data is too coarse for some rules (a rate's 60 s blocks). */
export const isLong = (w: BacktestWindow): boolean => w.toMs - w.fromMs > FINE_WINDOW_MS;

/** A request: the part of the window it is for, and the range it asks for (all ends inclusive). */
export interface Chunk {
  readonly fromMs: number;
  readonly toMs: number;
  readonly askFromMs: number;
  readonly askToMs: number;
}

/**
 * The requests that cover `w`, oldest first, each of as many ticks as every other whatever the
 * grid's offset. They are laid from the window's start, so the newest reaches past its end: a series
 * that ended before the window is never read, and takes no place among the server's 500. A
 * request keeps `6 h` of ticks (`23 h` when `like` is over 7 days) and has at least 12 min after
 * them; at an interval too long for two ticks it asks for one, which is raw as the evaluator's.
 * `like`: the window whose level this one shares (a lead's); by default itself.
 */
export function chunksOf(w: BacktestWindow, intervalMs: number, like: BacktestWindow = w): Chunk[] {
  const ticks = Math.max(1, Math.floor((isLong(like) ? LONG_KEEP_MS : FINE_KEEP_MS) / intervalMs));
  const span = ticks * intervalMs;
  const pad = ticks === 1 ? 0 : Math.ceil(PAD_MS / intervalMs) * intervalMs;
  const out: Chunk[] = [];
  for (let from = w.fromMs; from <= w.toMs; from += span) {
    const to = from + span - 1;
    out.push({
      fromMs: from,
      toMs: Math.min(to, w.toMs),
      askFromMs: from,
      askToMs: to + pad,
    });
  }
  return out;
}

/** The comparison read: 50 min (raw by the defaults), ending before the newest, unfinished blocks. */
const PROBE_MS = 50 * MIN_MS;
const PROBE_AGE_MS = 20 * MIN_MS;

/** The short read that a window of up to 7 days is compared with; null when none fits. */
export function probeOf(w: BacktestWindow, intervalMs: number): BacktestWindow | null {
  if (isLong(w)) return null;
  const toMs = w.toMs - PROBE_AGE_MS;
  // One tick at least.
  const fromMs = toMs - Math.max(PROBE_MS, intervalMs) + 1;
  return fromMs < w.fromMs ? null : { fromMs, toMs };
}

/** Joined series on one grid, as `BacktestData`. */
interface Joined {
  readonly startMs: number;
  readonly stepMs: number;
  readonly n: number;
  readonly series: readonly { readonly key: string; readonly values: Float64Array }[];
}

/** Values this close, relatively, are the same: sums over the same samples in another order. */
const SAME = 1e-6;

function same(a: number, b: number): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  return Math.abs(a - b) <= SAME * Math.max(Math.abs(a), Math.abs(b));
}

/** Whether a series of both `d` and the short read `probe` has another value at one tick. */
export function differs(d: Joined, probe: Joined): boolean {
  const byKey = new Map(d.series.map((s) => [s.key, s.values]));
  const off = Math.round((probe.startMs - d.startMs) / d.stepMs);
  return probe.series.some((s) => {
    const v = byKey.get(s.key);
    if (v === undefined) return false;
    return s.values.some((x, i) => {
      const y = v[i + off];
      return y !== undefined && !same(x, y);
    });
  });
}

/** The most reads in flight. */
export const MAX_IN_FLIGHT = 3;

interface Slots {
  used: number;
  readonly waiting: (() => void)[];
}
const slotsOf = new WeakMap<Api, Slots>();

export const aborted = (): DOMException => new DOMException('aborted', 'AbortError');

/** Runs `read` in one of `api`'s three slots, first come first served; an abort leaves the queue. */
export async function inSlot<T>(
  api: Api,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
): Promise<T> {
  let s = slotsOf.get(api);
  if (s === undefined) {
    s = { used: 0, waiting: [] };
    slotsOf.set(api, s);
  }
  const slots = s;
  const throwIfAborted = (): void => {
    if (signal?.aborted === true) throw aborted();
  };
  throwIfAborted();
  if (slots.used < MAX_IN_FLIGHT) slots.used++;
  else {
    // A slot is handed over: `used` stays.
    await new Promise<void>((resolve, reject) => {
      const go = (): void => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      const leave = (): void => {
        slots.waiting.splice(slots.waiting.indexOf(go), 1);
        reject(aborted());
      };
      slots.waiting.push(go);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }
  try {
    // Aborted between the hand-over and here.
    throwIfAborted();
    return await read();
  } finally {
    const next = slots.waiting.shift();
    if (next === undefined) slots.used--;
    else next();
  }
}

/** How long a request may take, its answer read (the server's deadline is as long). */
const REQUEST_TIMEOUT_MS = 10_000;
const LATE = 'late';

/** Runs `read` for at most 10 s: then its request is cancelled and it fails as a `timeout`. */
export async function inTime<T>(
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const own = new AbortController();
  const stop = (): void => {
    own.abort();
  };
  const timer = setTimeout(() => {
    own.abort(LATE);
  }, REQUEST_TIMEOUT_MS);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await read(own.signal);
  } catch (e) {
    // The caller's own abort stays one.
    if (own.signal.reason === LATE && !signal.aborted)
      throw new ApiError('timeout', 'the request took over 10 s');
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export interface ReadCounts {
  readonly done: number;
  readonly total: number;
}

/** What shows the counts; `counts` keeps its answer until they change. */
export interface Progress {
  readonly counts: () => ReadCounts | null;
  readonly subscribe: (cb: () => void) => () => void;
}

/** How many of a backtest's requests are answered: its window's, its past's and its lead's. */
export class ReadProgress implements Progress {
  private readonly parts = new Map<string, ReadCounts>();
  private sum: ReadCounts | null = null;
  private readonly subs = new Set<() => void>();
  set(part: string, c: ReadCounts): void {
    this.parts.set(part, c);
    let done = 0;
    let total = 0;
    for (const p of this.parts.values()) {
      done += p.done;
      total += p.total;
    }
    this.sum = { done, total };
    for (const cb of this.subs) cb();
  }
  /** Another backtest: its parts are set as they start. */
  reset(): void {
    this.parts.clear();
  }
  readonly counts = (): ReadCounts | null => this.sum;
  readonly subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  };
}
