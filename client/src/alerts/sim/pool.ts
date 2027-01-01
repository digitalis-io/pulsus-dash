/**
 * The backtest's simulation engine (#673 §3.3, §4.1; ALR-011, T03-026, ADR-0042): one per joined
 * data (the drawer's or the promote dialog's backtest), disposed with it.
 *
 * At or below `MAIN_THREAD_SAMPLES` (series × ticks) it simulates on the main thread, one
 * synchronous `simulateShard` per rule. Above it, a pool of min(4, series, max(1, ⌊cores / 2⌋))
 * shard workers each holds a contiguous range of the series (shard 0 the placeholder too) and
 * answers every run with its parts, which the main thread merges (`mergeFigures`). The data goes
 * to the workers once: SharedArrayBuffer views when the page is cross-origin isolated (no copy),
 * else structured-clone copies (the memory twice, T16 §4.5).
 *
 * The data may hold an SLO burn rule's lead before the window (#684 §4.4): each shard scores burn
 * rules over it (`ShardSource`), and the figures and the chart read the window only.
 *
 * Runs are latest-wins: while one is in flight only the newest request waits, the others are
 * dropped; a request equal to the last is a no-op. Every result carries the rule key of each rule
 * it was computed for, so a caller never shows one value's figures as another's (§4.1a). A worker
 * that fails or cannot start puts the engine in `error` (no silent fallback to the main thread,
 * T03-026). Messages of an older generation, or after `dispose`, are dropped.
 */
import { windowOf } from '../core/burn';
import type { Figures, FiguresContext } from '../core/figures';
import type { BacktestData } from '../core/simulate';
import type { SeriesFrame } from '../../data/frames';
import { spawnAppWorker } from '../../workers/policy';
import type { FromWorker, ToWorker } from './backtest.worker';
import { decimate } from './decimate';
import { mergeFigures, ShardCache, simulateShard } from './shard';
import { ShardSource } from './source';
import { ruleKey, type ShardPart, type ShardRange, type SimResult, type SimRule } from './types';

/** Series × ticks at or below which the main thread simulates, with no worker. */
export const MAIN_THREAD_SAMPLES = 500_000;
/** The most shard workers. */
export const MAX_WORKERS = 4;
/** The chart's buckets per series (`decimate`): at most 4 000 points a series without gaps. */
export const DECIMATE_BUCKETS = 2_000;

/** What the pool needs of a worker (a `Worker`; a fake in the tests). */
export interface SimWorker {
  postMessage(m: ToWorker, transfer?: Transferable[]): void;
  onmessage: ((e: { readonly data: FromWorker }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  terminate(): void;
}

/** The test seam: how workers start, isolation, the core count and the main-thread limit. */
export interface SimEnv {
  readonly spawn?: () => SimWorker;
  /**
   * Whether the page is cross-origin isolated (default `crossOriginIsolated`): the joined data is
   * then in SharedArrayBuffers (`joinChunks`), which `load` shares instead of copying.
   */
  readonly isolated?: boolean;
  readonly hardwareConcurrency?: number;
  readonly limit?: number;
}

export interface SimEngine {
  readonly status: 'loading' | 'ready' | 'error';
  /** Latest-wins; identical to the last request: a no-op. */
  run(rules: readonly SimRule[]): void;
  /** Re-merges the last parts under `ctx`; no re-simulation. */
  setContext(ctx: FiguresContext): void;
  /** The chart's series, decimated. */
  frame(): Promise<readonly SeriesFrame[]>;
  /** For `useSyncExternalStore`: called on every status change and result. */
  subscribe(cb: () => void): () => void;
  latest(): SimResult | null;
  /** Terminates the workers; later messages are dropped. */
  dispose(): void;
}

const NO_CONTEXT: FiguresContext = {
  history: { available: false },
  routing: null,
  ruleLabels: {},
  notify: false,
};

/** The rules' identity: ids and rule keys in order. */
const keyOf = (rules: readonly SimRule[]): string =>
  rules.map((r) => `${r.id}\u0000${ruleKey(r.rule)}`).join('\u0001');

const now = (): number => performance.now();

/** The shards of S series over k workers: contiguous, the placeholder in the first. */
export function shardRanges(s: number, k: number): ShardRange[] {
  return Array.from({ length: k }, (_, i) => ({
    from: Math.floor((i * s) / k),
    to: Math.floor(((i + 1) * s) / k),
    placeholder: i === 0,
  }));
}

/** The decimated chart series of d's series (in order) from their points. */
function framesOf(
  d: BacktestData,
  points: readonly { ts: Float64Array; vs: Float64Array }[],
): SeriesFrame[] {
  return d.series.map((s, k) => ({
    key: s.key,
    labels: s.labels,
    timestamps: points[k]?.ts ?? new Float64Array(0),
    values: points[k]?.vs ?? new Float64Array(0),
  }));
}

/** What both engines share: the subscribers, the context, the last parts and result. */
abstract class Base implements SimEngine {
  protected state: SimEngine['status'] = 'loading';
  protected ctx: FiguresContext = NO_CONTEXT;
  protected result: SimResult | null = null;
  /** The last merged run's parts per rule id, in shard order, and its rules. */
  protected lastParts: {
    seq: number;
    rules: readonly SimRule[];
    parts: Map<string, ShardPart[]>;
    ms: number;
  } | null = null;
  protected disposed = false;
  /** The window the figures and the chart read: the data without its burn lead. */
  protected readonly w: BacktestData;
  private readonly subs = new Set<() => void>();
  constructor(protected readonly d: BacktestData) {
    this.w = windowOf(d);
  }
  get status(): SimEngine['status'] {
    return this.state;
  }
  abstract run(rules: readonly SimRule[]): void;
  abstract frame(): Promise<readonly SeriesFrame[]>;
  abstract dispose(): void;
  subscribe(cb: () => void): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }
  latest(): SimResult | null {
    return this.result;
  }
  setContext(ctx: FiguresContext): void {
    this.ctx = ctx;
    const last = this.lastParts;
    if (last !== null) this.publish(last.seq, last.rules, last.parts, last.ms);
  }
  protected notify(): void {
    for (const cb of [...this.subs]) cb();
  }
  /** Merges each rule's parts into its figures and publishes the result. */
  protected publish(
    seq: number,
    rules: readonly SimRule[],
    parts: Map<string, ShardPart[]>,
    ms: number,
  ): void {
    this.lastParts = { seq, rules, parts, ms };
    const keys = new Map<string, string>();
    const figures = new Map<string, Figures>();
    for (const r of rules) {
      keys.set(r.id, ruleKey(r.rule));
      figures.set(r.id, mergeFigures(parts.get(r.id) ?? [], this.w, this.ctx));
    }
    this.result = { seq, keys, figures, ms };
    this.notify();
  }
}

/** At or below the limit: one synchronous shard of everything on the main thread. */
class MainEngine extends Base {
  private readonly range: ShardRange;
  private readonly source: ShardSource;
  private readonly cache = new ShardCache();
  private last = '';
  private seq = 0;
  private points: Promise<readonly SeriesFrame[]> | null = null;
  constructor(d: BacktestData) {
    super(d);
    this.range = { from: 0, to: d.series.length, placeholder: true };
    this.source = new ShardSource(d, this.range);
    this.state = 'ready';
  }
  run(rules: readonly SimRule[]): void {
    const key = keyOf(rules);
    if (this.disposed || key === this.last) return;
    this.last = key;
    const t0 = now();
    const parts = new Map<string, ShardPart[]>();
    for (const r of rules) {
      const p = this.source.preparedFor(r.rule);
      parts.set(r.id, [simulateShard(p, r, this.range, this.cache)]);
    }
    this.publish(++this.seq, rules, parts, now() - t0);
  }
  frame(): Promise<readonly SeriesFrame[]> {
    this.points ??= Promise.resolve(
      framesOf(
        this.w,
        this.w.series.map((s) =>
          decimate(this.w.startMs, this.w.stepMs, s.values, DECIMATE_BUCKETS),
        ),
      ),
    );
    return this.points;
  }
  dispose(): void {
    this.disposed = true;
  }
}

let generations = 0;

interface Inflight {
  readonly seq: number;
  readonly key: string;
  readonly rules: readonly SimRule[];
  readonly t0: number;
  readonly answers: (Map<string, ShardPart> | undefined)[];
}

/** Above the limit: the shard workers. */
class PoolEngine extends Base {
  private readonly gen = ++generations;
  private readonly workers: SimWorker[] = [];
  private readonly ranges: ShardRange[];
  private any: Uint8Array;
  private finite: Uint8Array;
  private loaded = 0;
  private seq = 0;
  private last = '';
  private inflight: Inflight | null = null;
  private next: readonly SimRule[] | null = null;
  private points: Promise<readonly SeriesFrame[]> | null = null;
  private decimating: {
    readonly answers: ({ ts: Float64Array; vs: Float64Array }[] | undefined)[];
    readonly resolve: (f: readonly SeriesFrame[]) => void;
    readonly reject: (e: Error) => void;
  } | null = null;

  constructor(d: BacktestData, env: SimEnv) {
    super(d);
    const s = d.series.length;
    const cores =
      env.hardwareConcurrency ??
      (typeof navigator === 'undefined' ? 2 : navigator.hardwareConcurrency);
    const k = Math.min(MAX_WORKERS, s, Math.max(1, Math.floor(cores / 2)));
    this.ranges = shardRanges(s, k);
    this.any = new Uint8Array(this.w.n);
    this.finite = new Uint8Array(this.w.n);
    const spawn = env.spawn ?? (() => spawnAppWorker('backtest') as unknown as SimWorker);
    try {
      for (let i = 0; i < k; i++) {
        const w = spawn();
        this.workers.push(w);
        w.onmessage = (e) => {
          this.onMessage(i, e.data);
        };
        w.onerror = () => {
          this.fail();
        };
      }
    } catch {
      this.fail();
      return;
    }
    this.ranges.forEach((r, i) => {
      const series = d.series.slice(r.from, r.to);
      this.workers[i]?.postMessage({
        t: 'load',
        gen: this.gen,
        range: r,
        startMs: d.startMs,
        stepMs: d.stepMs,
        n: d.n,
        lead: d.lead ?? 0,
        counts: d.counts === true,
        values: series.map((x) => x.values),
        past: series.map((x) => x.past),
      });
    });
  }

  run(rules: readonly SimRule[]): void {
    if (this.disposed || this.state === 'error') return;
    const key = keyOf(rules);
    if (this.inflight?.key === key) {
      this.next = null;
      this.last = key;
      return;
    }
    if (key === this.last) return;
    this.last = key;
    if (this.state === 'loading' || this.inflight !== null) this.next = rules;
    else this.dispatch(rules);
  }

  frame(): Promise<readonly SeriesFrame[]> {
    this.points ??= new Promise((resolve, reject) => {
      if (this.state === 'error') {
        reject(new Error('backtest: the pool failed'));
        return;
      }
      this.decimating = { answers: this.workers.map(() => undefined), resolve, reject };
      for (const w of this.workers) {
        w.postMessage({ t: 'decimate', gen: this.gen, buckets: DECIMATE_BUCKETS });
      }
    });
    return this.points;
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.workers) w.terminate();
    this.decimating?.reject(new Error('backtest: disposed'));
    this.decimating = null;
  }

  private dispatch(rules: readonly SimRule[]): void {
    this.next = null;
    const seq = ++this.seq;
    this.inflight = {
      seq,
      key: keyOf(rules),
      rules,
      t0: now(),
      answers: this.workers.map(() => undefined),
    };
    for (const w of this.workers)
      w.postMessage({ t: 'run', gen: this.gen, seq, rules: [...rules] });
  }

  private fail(): void {
    if (this.state === 'error') return;
    this.state = 'error';
    this.inflight = null;
    this.next = null;
    for (const w of this.workers) w.terminate();
    this.decimating?.reject(new Error('backtest: the pool failed'));
    this.decimating = null;
    this.notify();
  }

  private onMessage(i: number, m: FromWorker): void {
    if (this.disposed || m.gen !== this.gen || this.state === 'error') return;
    switch (m.t) {
      case 'loaded': {
        const p = m.present;
        for (let j = 0; j < p.length; j++) this.any[j] = (this.any[j] ?? 0) | (p[j] ?? 0);
        const f = m.finite;
        for (let j = 0; j < f.length; j++) this.finite[j] = (this.finite[j] ?? 0) | (f[j] ?? 0);
        this.loaded++;
        if (this.loaded < this.workers.length) return;
        const any = this.any;
        const finite = this.finite;
        this.any = new Uint8Array(0);
        this.finite = new Uint8Array(0);
        this.workers[0]?.postMessage({ t: 'presence', gen: this.gen, any, finite }, [
          any.buffer,
          finite.buffer,
        ]);
        this.state = 'ready';
        this.notify();
        const next = this.next;
        if (next !== null) this.dispatch(next);
        return;
      }
      case 'part': {
        const f = this.inflight;
        if (f === null || m.seq !== f.seq) return;
        f.answers[i] = new Map(m.parts);
        if (f.answers.some((a) => a === undefined)) return;
        const parts = new Map<string, ShardPart[]>();
        for (const r of f.rules) {
          parts.set(
            r.id,
            f.answers.map((a) => a?.get(r.id) ?? EMPTY_PART),
          );
        }
        this.inflight = null;
        this.publish(f.seq, f.rules, parts, now() - f.t0);
        const next = this.next;
        if (next !== null) this.dispatch(next);
        return;
      }
      case 'decimated': {
        const dec = this.decimating;
        if (dec === null) return;
        dec.answers[i] = m.series;
        if (dec.answers.some((a) => a === undefined)) return;
        this.decimating = null;
        dec.resolve(
          framesOf(
            this.w,
            dec.answers.flatMap((a) => a ?? []),
          ),
        );
        return;
      }
      case 'error':
        this.fail();
        return;
    }
  }
}

const EMPTY_PART: ShardPart = {
  spans: new Float64Array(0),
  markers: new Float64Array(0),
  outbox: new Float64Array(0),
  simulated: 0,
};

/**
 * The engine of `d`: the main thread at or below `env.limit` (default `MAIN_THREAD_SAMPLES`)
 * samples, else the shard pool.
 */
export function createSimEngine(d: BacktestData, env: SimEnv = {}): SimEngine {
  const limit = env.limit ?? MAIN_THREAD_SAMPLES;
  return d.series.length * d.n <= limit ? new MainEngine(d) : new PoolEngine(d, env);
}
