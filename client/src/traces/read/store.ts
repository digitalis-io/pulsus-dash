/**
 * The page's side of the reading of one trace: the body goes to the worker as it comes, and what the worker says is kept
 * here for the page. One store reads one trace once; it is ended when the page leaves or reads again.
 */
import type { TraceAttribute, TracesApi } from '../../api/traces';
import { spawnAppWorker } from '../../workers/policy';
import type {
  FromWorker,
  Silhouette,
  SpanDetail,
  SplitChoice,
  ToWorker,
  TraceColumns,
  TraceFacts,
  Trouble,
} from './protocol';

export interface TraceRead {
  /** `stopped`: by the user. `failed`: `error` says why; what came before it is here all the same. */
  readonly phase: 'reading' | 'stopped' | 'failed' | 'done';
  /** What the API threw, or what the worker says is wrong with the body. */
  readonly error: unknown;
  readonly cols: TraceColumns | null;
  readonly facts: TraceFacts | null;
  readonly splits: readonly SplitChoice[];
  /** The one of the whole trace first, then the last ones that were asked for. */
  readonly silhouettes: readonly Silhouette[];
  readonly details: ReadonlyMap<number, SpanDetail | 'loading' | 'dropped'>;
  /** What the server says it left out, or found odd. */
  readonly lost: readonly string[];
}

/** The body could be read to some point only. */
export class TraceTrouble extends Error {
  constructor(
    readonly why: Trouble | 'worker',
    message: string,
  ) {
    super(message);
  }
}

const NOTHING: TraceRead = {
  phase: 'reading',
  error: null,
  cols: null,
  facts: null,
  splits: [],
  silhouettes: [],
  details: new Map(),
  lost: [],
};

/** Silhouettes that are kept beside the whole one: where one zooms in and out again. */
const CLOSER = 3;
/** Steps whose attributes are kept: the pointer goes over many. */
const DETAILS = 2000;

export interface Ask {
  readonly tenant: string;
  readonly id: string;
  /** About when it was, ms; null: nobody knows. */
  readonly at: number | null;
}

export class TraceStore {
  private now: TraceRead = NOTHING;
  private worker: Worker | null = null;
  private readonly off = new AbortController();
  private readonly listeners = new Set<() => void>();
  private asked = false;
  /** The worker says nothing any more. */
  private dead = false;

  /** Begins to read; each trace has a worker of its own, so leaving frees all of it. */
  start(api: () => Promise<TracesApi>, { tenant, id, at }: Ask): void {
    const { signal } = this.off;
    try {
      this.worker = spawnAppWorker('trace');
    } catch (e) {
      this.dead = true;
      this.fail(new TraceTrouble('worker', e instanceof Error ? e.message : String(e)));
      return;
    }
    this.worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      this.take(data);
    };
    this.worker.onerror = (e) => {
      this.dead = true;
      this.fail(new TraceTrouble('worker', e.message));
    };
    const post = (bytes: ArrayBuffer): void => {
      if (!signal.aborted)
        this.worker?.postMessage({ t: 'chunk', bytes } satisfies ToWorker, [bytes]);
    };
    api()
      .then((t) => t.trace(tenant, id, at, post, signal))
      .then(
        () => {
          if (!signal.aborted) this.post({ t: 'done' });
        },
        (e: unknown) => {
          if (!signal.aborted) this.fail(e);
        },
      );
  }

  readonly get = (): TraceRead => this.now;

  readonly subscribe = (f: () => void): (() => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };

  split(asked: TraceAttribute | null, liked: TraceAttribute | null): void {
    this.post({ t: 'split', asked, liked });
  }

  /** A closer silhouette; one at a time, and the page asks again when it has another view. */
  closer(from: number, to: number): void {
    if (this.asked) return;
    this.asked = true;
    this.post({ t: 'silhouette', from, to });
  }

  detail(i: number): void {
    const known = this.now.details.get(i);
    if (known !== undefined) return;
    if (this.dead) {
      this.set({ details: new Map(this.now.details).set(i, 'dropped') });
      return;
    }
    this.set({ details: new Map(this.now.details).set(i, 'loading') });
    this.post({ t: 'span', i });
  }

  /** The user doesn't want to wait. What was read stays. */
  stop(): void {
    if (this.now.phase !== 'reading') return;
    this.off.abort();
    this.set({ phase: 'stopped' });
    this.over();
  }

  end(): void {
    this.off.abort();
    this.worker?.terminate();
    this.worker = null;
    this.listeners.clear();
  }

  private post(m: ToWorker): void {
    this.worker?.postMessage(m);
  }

  private set(p: Partial<TraceRead>): void {
    this.now = { ...this.now, ...p };
    for (const f of [...this.listeners]) f();
  }

  private fail(error: unknown): void {
    const ours = error instanceof TraceTrouble && (error.why === 'worker' || error.why === 'work');
    const { phase } = this.now;
    if (phase === 'reading' || ours) this.set({ phase: 'failed', error });
    this.off.abort();
    if (phase === 'reading' || ours) this.over();
  }

  /** Nothing more of the body comes: what isn't in the worker by now won't be. */
  private over(): void {
    this.post({ t: 'over' });
    this.askAgain();
  }

  /** The steps that were asked for before their attributes had come. */
  private askAgain(): void {
    const waiting = [...this.now.details].filter(([, d]) => d === 'loading').map(([i]) => i);
    if (this.dead && waiting.length > 0) {
      const details = new Map(this.now.details);
      for (const i of waiting) details.set(i, 'dropped');
      this.set({ details });
    } else for (const i of waiting) this.post({ t: 'span', i });
  }

  private take(m: FromWorker): void {
    switch (m.t) {
      case 'trace':
        this.set({ cols: m.cols });
        return;
      case 'facts':
        this.asked = false;
        this.set({ facts: m.facts, splits: m.splits, silhouettes: [] });
        return;
      case 'silhouette': {
        this.asked = false;
        const [whole, ...closer] = this.now.silhouettes;
        this.set({
          silhouettes: whole === undefined ? [m.of] : [whole, m.of, ...closer].slice(0, 1 + CLOSER),
        });
        return;
      }
      case 'span': {
        // One that hasn't come is asked for again when all has.
        const details = new Map(this.now.details).set(m.i, m.detail);
        // The first step's stays: why it failed stands above the lanes.
        const oldest =
          details.size > DETAILS ? [...details.keys()].find((i) => i !== 0) : undefined;
        if (oldest !== undefined) details.delete(oldest);
        this.set({ details });
        return;
      }
      case 'end': {
        this.set({ phase: 'done', lost: m.lost });
        this.askAgain();
        return;
      }
      case 'error':
        this.fail(new TraceTrouble(m.why, m.message));
    }
  }
}
