/**
 * The page's one scheduler of board range requests (#304 §4.6, §A.10; T04-013, T07-009, T07-010):
 * a FIFO queue per class, at most N in flight in total and L non-interactive, where N/L is 6/4 over
 * HTTP/1.1 or an unknown protocol and the bootstrap's caps (by default 16/10, config
 * `client.http2_*`) when the API answers over HTTP/2 or HTTP/3 (#554). While
 * non-interactive work waits and none runs, interactive holds at most N − 1, so prefetch always gets
 * a slot; an interactive job that finds all N taken with ≥ 2 non-interactive running preempts the
 * newest of them (aborted, requeued at the head of its class). Cancelling a running job aborts its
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
}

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
 * The `nextHopProtocol` of the latest response of this app's own API (`origin`, path
 * `/api/dash/`) among `entries` (Resource Timing order). Other origins never count. An empty value
 * on that latest entry (a cache hit, a response without timing data) is unknown: undefined, with
 * no fallback to an older entry.
 */
export function apiProtocol(entries: readonly TimingEntry[], origin: string): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e === undefined || !isOwnApi(e.name, origin)) continue;
    const p = e.nextHopProtocol;
    return p === undefined || p === '' ? undefined : p;
  }
  return undefined;
}

/** Where the scheduler reads its caps on every pump. */
export interface LimitsSource {
  current(): Limits;
  /** The bootstrap's caps over HTTP/2 or HTTP/3; undefined: none (an old BFF). */
  configure(multiplexed: Limits | undefined): void;
}

/** Fixed caps (tests, a single-request harness): `configure` is ignored. */
export const fixedLimits = (l: Limits): LimitsSource => ({
  current: () => l,
  configure: () => undefined,
});

/** While the protocol is unknown, Resource Timing is read again at most this often. */
const DETECT_RETRY_MS = 1_000;

const resourceEntries = (): readonly TimingEntry[] => {
  const perf = globalThis.performance as Performance | undefined;
  return perf !== undefined && typeof perf.getEntriesByType === 'function'
    ? perf.getEntriesByType('resource')
    : [];
};

const pageOrigin = (): string => {
  const loc = (globalThis as { location?: { origin?: string } }).location;
  return loc?.origin ?? '';
};

/**
 * The default source, with the caps the bootstrap configures. The protocol is the latest own-API
 * entry's (`apiProtocol`): while it is unknown the caps are HTTP/1.1's and Resource Timing is read
 * again at most once a second. **Latching:** the first known protocol of an own-API entry is kept
 * for the page (one origin's connection does not change protocol under it), so a later entry with
 * an empty value does not lower the caps; a foreign entry never latches anything.
 */
export function connectionLimits(
  io: {
    readonly entries?: () => readonly TimingEntry[];
    readonly now?: () => number;
    readonly origin?: string;
  } = {},
): LimitsSource {
  const entries = io.entries ?? resourceEntries;
  const now = io.now ?? (() => performance.now());
  const origin = io.origin ?? pageOrigin();
  let protocol: string | undefined;
  let checkedAt = -Infinity;
  let multiplexed: Limits | undefined;
  return {
    current() {
      if (protocol === undefined) {
        const t = now();
        if (t - checkedAt >= DETECT_RETRY_MS) {
          checkedAt = t;
          protocol = apiProtocol(entries(), origin);
        }
      }
      return limitsFor(protocol, multiplexed);
    },
    configure(l) {
      multiplexed = l;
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

export const priorityOf = (c: RangeClass): FetchPriority =>
  c === 'interactive' ? 'high' : c === 'refine' ? 'auto' : 'low';

export interface Job {
  /** Store jobs: `${idKey}|${k0}|${k1}|${epoch}|${anchorMs}`; `exec`: unique. */
  readonly key: string;
  cls: RangeClass;
  readonly run: (signal: AbortSignal, priority: FetchPriority) => Promise<void>;
}

export interface Scheduler {
  /** A job of a key already queued or running only upgrades that one. */
  submit(job: Job): void;
  /** Raises a queued or running job's class (never lowers it). */
  upgrade(key: string, cls: RangeClass): void;
  /** Queued: dropped; running: aborted. */
  cancel(key: string): void;
  has(key: string): boolean;
  /**
   * A single request (bypass, ineligible, a LogQL frame and its volume): an `interactive` job;
   * the caller's signal cancels it.
   */
  exec<T>(
    signal: AbortSignal | undefined,
    f: (s: AbortSignal, p: 'high') => Promise<T>,
  ): Promise<T>;
  stats(): { readonly inFlight: number; readonly lowInFlight: number; readonly queued: number };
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
  let seq = 0;
  let execSeq = 0;
  let pumpQueued = false;
  let pumping = false;

  const lowRunning = (): number => {
    let n = 0;
    for (const r of running.values()) if (r.job.cls !== 'interactive') n++;
    return n;
  };
  const lowQueued = (): number =>
    queues.refine.length + queues.prefetch.length + queues.background.length;

  const start = (job: Job): void => {
    const ctrl = new AbortController();
    const r: Running = { job, ctrl, seq: ++seq };
    running.set(job.key, r);
    const done = (): void => {
      if (running.get(job.key) === r) running.delete(job.key);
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
    const { inFlight: maxInFlight, lowInFlight: maxLowInFlight } = limits.current();
    // Interactive's share while non-interactive work waits with none running: one slot reserved.
    const interactiveReserved = maxInFlight - 1;
    for (;;) {
      const inFlight = running.size;
      const low = lowRunning();
      const interactiveRunning = inFlight - low;
      if (queues.interactive.length > 0) {
        const limit = lowQueued() > 0 && low === 0 ? interactiveReserved : maxInFlight;
        if (inFlight < maxInFlight && interactiveRunning < limit) {
          const job = take('interactive');
          if (job !== undefined) start(job);
          continue;
        }
        if (inFlight >= maxInFlight && low >= 2) {
          // Preempt the newest non-interactive job.
          let newest: Running | null = null;
          for (const r of running.values()) {
            if (r.job.cls !== 'interactive' && (newest === null || r.seq > newest.seq)) newest = r;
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
        const cls = ORDER.find((c) => c !== 'interactive' && queues[c].length > 0);
        if (cls !== undefined) {
          const job = take(cls);
          if (job !== undefined) start(job);
          continue;
        }
      }
      return;
    }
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
        r.ctrl.abort(abortError());
        schedule();
      }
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
    stats: () => ({ inFlight: running.size, lowInFlight: lowRunning(), queued: queued.size }),
    configure(multiplexed) {
      limits.configure(multiplexed);
      schedule();
    },
  };
  return s;
}
