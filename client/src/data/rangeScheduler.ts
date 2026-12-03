/**
 * The page's one scheduler of board range requests (#304 §4.6, §A.10; T04-013, T07-009, T07-010):
 * a FIFO queue per class, at most N in flight in total and L non-interactive, where N/L is 6/4 over
 * HTTP/1.1 or an unknown protocol and the bootstrap's caps (by default 16/10, config
 * `client.http2_*`) when the API answers over HTTP/2 or HTTP/3 (#554). The classes split into the
 * foreground (`interactive`, `refine`: what is on screen) and the context (`prefetch`,
 * `background`: the flanks and the ladder, #562, ADR-0075). At most `contextCap` context jobs run
 * (2 over HTTP/1.1, 5 at the HTTP/2 default), and none starts while the store holds them (`hold`).
 * While startable non-interactive work waits and none runs, interactive holds at most N − 1, so it
 * always gets a slot; held context reserves none. An interactive job that finds exactly N running,
 * with ≥ 2 non-interactive of which ≥ 1 context, preempts the newest context job (aborted, requeued
 * at the head of its class); `refine`, the visible fine pass, is never preempted. Above N (after
 * the caps dropped) it waits for running work to fall to N. Cancelling a running job aborts its
 * fetch (HTTP/2 RST). A job starts in its `submit` call when a slot is free; a finished job's slot
 * is refilled in a microtask. The limits are read on every pump, so they rise once the protocol is
 * known and the bootstrap has configured the HTTP/2 caps (`configure`).
 */
export type RangeClass = 'interactive' | 'refine' | 'prefetch' | 'background';
/** The fetch's `priority`: interactive `high`, refine `auto`, the rest `low`. */
export type FetchPriority = 'high' | 'auto' | 'low';

/** The scheduler's caps: requests in flight in total, and of them non-interactive. */
export interface Limits {
  readonly inFlight: number;
  readonly lowInFlight: number;
}
/** HTTP/1.1 (about 6 connections per host), an unknown protocol, or no configured caps. */
export const HTTP1_LIMITS: Limits = { inFlight: 6, lowInFlight: 4 };
/** The BFF's default caps over HTTP/2 or HTTP/3 (config `client.http2_*`). */
export const MULTIPLEXED_LIMITS: Limits = { inFlight: 16, lowInFlight: 10 };

/** A Resource Timing entry's fields the detection reads. */
export interface TimingEntry {
  readonly name: string;
  readonly nextHopProtocol?: string;
  readonly responseEnd?: number;
  readonly startTime?: number;
  readonly duration?: number;
}

/** When the response completed: `responseEnd`, else `startTime + duration`; unknown is -∞. */
const completedAt = (e: TimingEntry): number =>
  e.responseEnd !== undefined && e.responseEnd > 0
    ? e.responseEnd
    : e.startTime !== undefined && e.duration !== undefined
      ? e.startTime + e.duration
      : -Infinity;

/**
 * `h2` and `h3` (ALPN ids) multiplex and take the bootstrap's caps; anything else (empty or
 * unknown), or no caps from the bootstrap, keeps HTTP/1.1's.
 */
export const limitsFor = (protocol: string | undefined, multiplexed: Limits | undefined): Limits =>
  (protocol === 'h2' || protocol === 'h3') && multiplexed !== undefined
    ? multiplexed
    : HTTP1_LIMITS;

/** The BFF's API routes; the client calls them on its own origin (`HttpApi`'s base URL is ''). */
const API_PATH = '/api/dash/';

const isOwnApi = (url: string, origin: string): boolean => {
  try {
    const u = new URL(url);
    return u.origin === origin && u.pathname.startsWith(API_PATH);
  } catch {
    return false;
  }
};

/**
 * The most recently completed entry of this app's own API (`origin`, path `/api/dash/`) among
 * `entries` (by `completedAt`, not list order: entries come in start order, and an older request
 * can finish last); a tie goes to the later in the list.
 */
function latestApiEntry(entries: readonly TimingEntry[], origin: string): TimingEntry | undefined {
  let best: TimingEntry | undefined;
  for (const e of entries) {
    if (!isOwnApi(e.name, origin)) continue;
    if (best === undefined || completedAt(e) >= completedAt(best)) best = e;
  }
  return best;
}

const known = (p: string | undefined): string | undefined => (p === '' ? undefined : p);

/**
 * The `nextHopProtocol` of the most recently completed response of this app's own API (`origin`,
 * path `/api/dash/`) among `entries` (`latestApiEntry`). Other origins never count. An empty value
 * on that latest entry (a cache hit, a response without timing data) is unknown: undefined, with
 * no fallback to an older entry.
 */
export const apiProtocol = (entries: readonly TimingEntry[], origin: string): string | undefined =>
  known(latestApiEntry(entries, origin)?.nextHopProtocol);

/** Where the scheduler reads its caps on every pump. */
export interface LimitsSource {
  current(): Limits;
  /** The bootstrap's caps over HTTP/2 or HTTP/3; undefined: none (an old BFF). */
  configure(multiplexed: Limits | undefined): void;
  /** `cb` runs when `current()` changes on its own (a new protocol class); one listener. */
  onChange(cb: () => void): void;
}

/** Fixed caps (tests, a single-request harness): `configure` is ignored. */
export const fixedLimits = (l: Limits): LimitsSource => ({
  current: () => l,
  configure: () => undefined,
  onChange: () => undefined,
});

/**
 * Calls `cb` with each batch of resource entries, the buffered ones first. False: no
 * `PerformanceObserver` (or no `resource` type), so the protocol stays unknown.
 */
export type ObserveResources = (cb: (entries: readonly TimingEntry[]) => void) => boolean;

const observeResources: ObserveResources = (cb) => {
  const PO = (globalThis as { PerformanceObserver?: typeof PerformanceObserver })
    .PerformanceObserver;
  if (PO === undefined) return false;
  try {
    // Observing, not scanning `getEntriesByType`: a full resource-timing buffer (250 entries by
    // default, which a long-lived board exceeds) would otherwise freeze the latest entry.
    new PO((list) => {
      cb(list.getEntries());
    }).observe({ type: 'resource', buffered: true });
    return true;
  } catch {
    return false;
  }
};

const pageOrigin = (): string => {
  const loc = (globalThis as { location?: { origin?: string } }).location;
  return loc?.origin ?? '';
};

/**
 * The default source, with the caps the bootstrap configures. A `PerformanceObserver` keeps the
 * most recently completed entry of this app's own API (a running maximum of `completedAt` across
 * batches); its `nextHopProtocol` decides the caps (`limitsFor`): `h2`
 * or `h3` the configured ones, anything else (`http/1.1`, empty, unknown, no observer) HTTP/1.1's.
 * Event-driven and with no latch: a batch that changes the protocol's class (multiplexed or not)
 * calls `onChange` at once, and the scheduler pumps in a microtask. A drop takes effect on that
 * pump (running jobs are not aborted; the scheduler stops filling above the lower cap).
 */
export function connectionLimits(
  io: {
    readonly observe?: ObserveResources;
    readonly origin?: string;
  } = {},
): LimitsSource {
  const origin = io.origin ?? pageOrigin();
  let latest: string | undefined;
  let latestAt = -Infinity;
  let multiplexed: Limits | undefined;
  let changed: () => void = () => undefined;
  const isMultiplexed = (p: string | undefined): boolean => p === 'h2' || p === 'h3';
  (io.observe ?? observeResources)((entries) => {
    // A running maximum across batches: an entry that completed earlier never overrides a later one.
    const e = latestApiEntry(entries, origin);
    if (e === undefined || completedAt(e) < latestAt) return;
    const was = isMultiplexed(latest);
    latestAt = completedAt(e);
    latest = known(e.nextHopProtocol);
    if (isMultiplexed(latest) !== was) changed();
  });
  return {
    current: () => limitsFor(latest, multiplexed),
    configure(l) {
      multiplexed = l;
    },
    onChange(cb) {
      changed = cb;
    },
  };
}

const ORDER: readonly RangeClass[] = ['interactive', 'refine', 'prefetch', 'background'];
const RANK: Readonly<Record<RangeClass, number>> = {
  interactive: 0,
  refine: 1,
  prefetch: 2,
  background: 3,
};

/** The flanks and the ladder: work that serves a later gesture, not what is on screen (#562). */
export const isContext = (c: RangeClass): boolean => c === 'prefetch' || c === 'background';
/** Context jobs in flight at most: HTTP/1.1 2, the HTTP/2 default 5. */
export const contextCap = (l: Limits): number => Math.max(1, Math.floor(l.lowInFlight / 2));

export const priorityOf = (c: RangeClass): FetchPriority =>
  c === 'interactive' ? 'high' : c === 'refine' ? 'auto' : 'low';

export interface Job {
  /** Store jobs: `${idKey}|${k0}|${k1}|${epoch}|${anchorMs}`; `exec`: unique. */
  readonly key: string;
  cls: RangeClass;
  readonly run: (signal: AbortSignal, priority: FetchPriority) => Promise<void>;
  /** Called when the scheduler aborts it for good as `disposable` (not requeued). */
  readonly onDropped?: () => void;
}

export interface Scheduler {
  /** A job of a key already queued or running only upgrades that one. */
  submit(job: Job): void;
  /** Raises a queued or running job's class (never lowers it). */
  upgrade(key: string, cls: RangeClass): void;
  /** Queued: dropped; running: aborted. */
  cancel(key: string): void;
  /**
   * Marks a running job that no view needs (a kept pass, #562) as disposable, or not again: while
   * visible work (interactive, refine) waits and nothing can start, the newest disposable job is
   * aborted for good (`onDropped`), before any other rule applies.
   */
  disposable(key: string, on: boolean): void;
  has(key: string): boolean;
  /**
   * A single request (bypass, ineligible, a LogQL frame and its volume): an `interactive` job;
   * the caller's signal cancels it.
   */
  exec<T>(
    signal: AbortSignal | undefined,
    f: (s: AbortSignal, p: 'high') => Promise<T>,
  ): Promise<T>;
  /** True: no context job starts; running ones finish. Default false. Pumps on change. */
  hold(held: boolean): void;
  stats(): {
    readonly inFlight: number;
    readonly lowInFlight: number;
    readonly queued: number;
    readonly contextInFlight: number;
    readonly held: boolean;
  };
  /** The bootstrap's caps over HTTP/2 or HTTP/3 (#554); freed room is filled at once. */
  configure(multiplexed: Limits | undefined): void;
}

interface Running {
  readonly job: Job;
  readonly ctrl: AbortController;
  readonly seq: number;
}

const abortError = (): DOMException => new DOMException('cancelled', 'AbortError');

export function createScheduler(limits: LimitsSource = connectionLimits()): Scheduler {
  const queues: Record<RangeClass, Job[]> = {
    interactive: [],
    refine: [],
    prefetch: [],
    background: [],
  };
  const queued = new Map<string, Job>();
  const running = new Map<string, Running>();
  const disposables = new Set<string>();
  let seq = 0;
  let execSeq = 0;
  let held = false;
  let pumpQueued = false;
  let pumping = false;
  // A protocol change refills (or stops filling) at once, with no other scheduler event.
  limits.onChange(() => {
    schedule();
  });

  const lowRunning = (): number => {
    let n = 0;
    for (const r of running.values()) if (r.job.cls !== 'interactive') n++;
    return n;
  };
  const contextRunning = (): number => {
    let n = 0;
    for (const r of running.values()) if (isContext(r.job.cls)) n++;
    return n;
  };
  /** Non-interactive work that could start now: held context cannot (#562). */
  const startableLow = (): number =>
    queues.refine.length + (held ? 0 : queues.prefetch.length + queues.background.length);

  const start = (job: Job): void => {
    const ctrl = new AbortController();
    const r: Running = { job, ctrl, seq: ++seq };
    running.set(job.key, r);
    const done = (): void => {
      if (running.get(job.key) === r) {
        running.delete(job.key);
        disposables.delete(job.key);
      }
      schedule();
    };
    let p: Promise<void>;
    try {
      p = job.run(ctrl.signal, priorityOf(job.cls));
    } catch {
      done();
      return;
    }
    p.then(done, done);
  };

  const take = (cls: RangeClass): Job | undefined => {
    const job = queues[cls].shift();
    if (job !== undefined) queued.delete(job.key);
    return job;
  };

  const enqueue = (job: Job, front = false): void => {
    queued.set(job.key, job);
    if (front) queues[job.cls].unshift(job);
    else queues[job.cls].push(job);
  };

  const pump = (): void => {
    pumpQueued = false;
    if (pumping) return;
    pumping = true;
    try {
      pumpOnce();
    } finally {
      pumping = false;
    }
  };

  const pumpOnce = (): void => {
    const L = limits.current();
    const { inFlight: maxInFlight, lowInFlight: maxLowInFlight } = L;
    const maxContext = contextCap(L);
    // Interactive's share while startable non-interactive work waits with none running: one slot
    // reserved.
    const interactiveReserved = maxInFlight - 1;
    for (;;) {
      const inFlight = running.size;
      const low = lowRunning();
      const ctx = contextRunning();
      const interactiveRunning = inFlight - low;
      if (queues.interactive.length > 0) {
        const limit = startableLow() > 0 && low === 0 ? interactiveReserved : maxInFlight;
        if (inFlight < maxInFlight && interactiveRunning < limit) {
          const job = take('interactive');
          if (job !== undefined) start(job);
          continue;
        }
        // Only at the cap: the abort and the start keep it there. Above it (after the caps dropped)
        // the job waits for running work to fall to the cap like any other. One non-interactive
        // job always keeps running (the reserved slot's progress); only a context job is taken,
        // never `refine` (#562).
        // A kept pass no view needs gives its slot first (#562), before any preemption.
        if (inFlight >= maxInFlight && dropDisposable(false)) continue;
        if (inFlight === maxInFlight && low >= 2 && ctx >= 1) {
          let newest: Running | null = null;
          for (const r of running.values()) {
            if (isContext(r.job.cls) && (newest === null || r.seq > newest.seq)) newest = r;
          }
          if (newest !== null) {
            running.delete(newest.job.key);
            newest.ctrl.abort(abortError());
            enqueue(newest.job, true);
            const job = take('interactive');
            if (job !== undefined) start(job);
            continue;
          }
        }
      }
      if (
        inFlight < maxInFlight &&
        low < maxLowInFlight &&
        (queues.interactive.length === 0 || low === 0)
      ) {
        const contextShut = held || ctx >= maxContext;
        const cls = ORDER.find(
          (c) => c !== 'interactive' && queues[c].length > 0 && !(contextShut && isContext(c)),
        );
        if (cls !== undefined) {
          const job = take(cls);
          if (job !== undefined) start(job);
          continue;
        }
      }
      // Nothing could start: a disposable job gives its slot to refine waiting at a cap (#562).
      const refineWaits = queues.refine.length > 0 && queues.interactive.length === 0;
      if (refineWaits && inFlight >= maxInFlight && dropDisposable(false)) continue;
      // Refine held at the non-interactive cap: only a non-interactive slot helps.
      if (refineWaits && low >= maxLowInFlight && dropDisposable(true)) continue;
      return;
    }
  };

  /** Aborts the newest running disposable job (`lowOnly`: non-interactive) for good; false if none. */
  const dropDisposable = (lowOnly: boolean): boolean => {
    let newest: Running | null = null;
    for (const key of disposables) {
      const r = running.get(key);
      if (r === undefined || (lowOnly && r.job.cls === 'interactive')) continue;
      if (newest === null || r.seq > newest.seq) newest = r;
    }
    if (newest === null) return false;
    running.delete(newest.job.key);
    disposables.delete(newest.job.key);
    newest.ctrl.abort(abortError());
    newest.job.onDropped?.();
    return true;
  };

  const schedule = (): void => {
    if (pumpQueued) return;
    pumpQueued = true;
    queueMicrotask(pump);
  };

  const upgrade = (key: string, cls: RangeClass): void => {
    const q = queued.get(key);
    if (q !== undefined) {
      if (RANK[cls] >= RANK[q.cls]) return;
      const list = queues[q.cls];
      list.splice(list.indexOf(q), 1);
      q.cls = cls;
      queues[cls].push(q);
      schedule();
      return;
    }
    const r = running.get(key);
    if (r !== undefined && RANK[cls] < RANK[r.job.cls]) r.job.cls = cls;
  };

  const s: Scheduler = {
    submit(job) {
      if (queued.has(job.key) || running.has(job.key)) {
        upgrade(job.key, job.cls);
        return;
      }
      enqueue(job);
      pump();
    },
    upgrade,
    cancel(key) {
      const q = queued.get(key);
      if (q !== undefined) {
        queued.delete(key);
        const list = queues[q.cls];
        list.splice(list.indexOf(q), 1);
        return;
      }
      const r = running.get(key);
      if (r !== undefined) {
        running.delete(key);
        disposables.delete(key);
        r.ctrl.abort(abortError());
        schedule();
      }
    },
    disposable(key, on) {
      if (!on) {
        disposables.delete(key);
        return;
      }
      if (!running.has(key)) return;
      disposables.add(key);
      schedule();
    },
    has: (key) => queued.has(key) || running.has(key),
    exec(signal, f) {
      return new Promise((resolve, reject: (e: Error) => void) => {
        if (signal?.aborted === true) {
          reject(abortError());
          return;
        }
        const key = `exec|${String(++execSeq)}`;
        let settled = false;
        const settle = (ok: boolean, v: unknown): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          if (ok) resolve(v as never);
          else reject(v instanceof Error ? v : new Error(String(v)));
        };
        const onAbort = (): void => {
          s.cancel(key);
          settle(false, abortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        s.submit({
          key,
          cls: 'interactive',
          run: (sig) =>
            f(sig, 'high').then(
              (v) => {
                settle(true, v);
              },
              (e: unknown) => {
                settle(false, e);
              },
            ),
        });
      });
    },
    hold(h) {
      if (h === held) return;
      held = h;
      schedule();
    },
    stats: () => ({
      inFlight: running.size,
      lowInFlight: lowRunning(),
      queued: queued.size,
      contextInFlight: contextRunning(),
      held,
    }),
    configure(multiplexed) {
      limits.configure(multiplexed);
      schedule();
    },
  };
  return s;
}
