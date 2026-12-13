/**
 * The backtest's shard worker (#673 §3.2; ALR-011, ADR-0042, T03-026): an application worker
 * (`spawnAppWorker('backtest')`) that holds one shard of the joined series, prepared once, and
 * answers each run with its part of every rule. The main thread (`pool.ts`) owns the data (shared
 * when the page is cross-origin isolated, else copied here), the merge and the figures. It reads
 * no text catalogue: what it returns is numbers only (`ci:worker-allowlist` worker-catalogue).
 *
 * Protocol: `load` (the shard's series and its range) → `loaded` with the shard's presence;
 * `presence` (shard 0 only: the OR of every shard's, which the placeholder steps on); `run` →
 * `part` (per rule id, arrays transferred); `decimate` → `decimated` (the chart's points). Every
 * message carries the engine's generation; any failure answers `error`. `onmessage` is bound only
 * inside a dedicated worker, so the tests drive `handleMessage` directly.
 */
import { prepare, withPresence, type BacktestData, type Prepared } from '../core/simulate';
import { decimate } from './decimate';
import { ShardCache, simulateShard } from './shard';
import type { ShardPart, ShardRange, SimRule } from './types';

export type ToWorker =
  | {
      readonly t: 'load';
      readonly gen: number;
      readonly range: ShardRange;
      readonly startMs: number;
      readonly stepMs: number;
      readonly n: number;
      /** The shard's series' values, in range order: SharedArrayBuffer views, else copies. */
      readonly values: Float64Array[];
      readonly past: (Float64Array | null)[];
    }
  | { readonly t: 'presence'; readonly gen: number; readonly any: Uint8Array }
  | { readonly t: 'run'; readonly gen: number; readonly seq: number; readonly rules: SimRule[] }
  | { readonly t: 'decimate'; readonly gen: number; readonly buckets: number };

export type FromWorker =
  | { readonly t: 'loaded'; readonly gen: number; readonly present: Uint8Array }
  | {
      readonly t: 'part';
      readonly gen: number;
      readonly seq: number;
      readonly parts: [string, ShardPart][];
    }
  | {
      readonly t: 'decimated';
      readonly gen: number;
      readonly series: { ts: Float64Array; vs: Float64Array }[];
    }
  | { readonly t: 'error'; readonly gen: number; readonly message: string };

export interface WorkerState {
  gen: number;
  range: ShardRange | null;
  prepared: Prepared | null;
  cache: ShardCache;
}

export function newWorkerState(): WorkerState {
  return { gen: -1, range: null, prepared: null, cache: new ShardCache() };
}

const NONE = new Float64Array(0);

/** The shard's data: its series at their global indexes, the ones before it empty. */
function shardData(m: Extract<ToWorker, { t: 'load' }>): BacktestData {
  const series = Array.from({ length: m.range.to }, (_, k) => {
    const j = k - m.range.from;
    return {
      key: '',
      labels: {},
      values: j >= 0 ? (m.values[j] ?? NONE) : NONE,
      past: j >= 0 ? (m.past[j] ?? null) : null,
    };
  });
  return { startMs: m.startMs, stepMs: m.stepMs, n: m.n, series, truncated: false };
}

type Reply = { readonly reply: FromWorker; readonly transfer: Transferable[] } | null;

/** One message's answer; null for none. Never throws: a failure is an `error` answer. */
export function handleMessage(s: WorkerState, m: ToWorker): Reply {
  try {
    if (m.t === 'load') {
      s.gen = m.gen;
      s.range = m.range;
      s.prepared = prepare(shardData(m), m.range);
      s.cache = new ShardCache();
      const present = s.prepared.anyPresent.slice();
      return { reply: { t: 'loaded', gen: m.gen, present }, transfer: [present.buffer] };
    }
    if (m.gen !== s.gen) return null;
    const p = s.prepared;
    const range = s.range;
    if (p === null || range === null) throw new Error('backtest worker: not loaded');
    switch (m.t) {
      case 'presence':
        s.prepared = withPresence(p, m.any);
        return null;
      case 'run': {
        const parts: [string, ShardPart][] = m.rules.map((r) => [
          r.id,
          simulateShard(p, r, range, s.cache),
        ]);
        const transfer = parts.flatMap(([, x]) => [
          x.spans.buffer,
          x.markers.buffer,
          x.outbox.buffer,
        ]);
        return { reply: { t: 'part', gen: m.gen, seq: m.seq, parts }, transfer };
      }
      case 'decimate': {
        const d = p.data;
        const series: { ts: Float64Array; vs: Float64Array }[] = [];
        for (let k = range.from; k < range.to; k++) {
          series.push(decimate(d.startMs, d.stepMs, d.series[k]?.values ?? NONE, m.buckets));
        }
        const transfer = series.flatMap((x) => [x.ts.buffer, x.vs.buffer]);
        return { reply: { t: 'decimated', gen: m.gen, series }, transfer };
      }
    }
  } catch (e) {
    return {
      reply: { t: 'error', gen: m.gen, message: e instanceof Error ? e.message : String(e) },
      transfer: [],
    };
  }
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  postMessage(m: FromWorker, transfer: Transferable[]): void;
}

{
  const scope = globalThis as { DedicatedWorkerGlobalScope?: abstract new () => unknown };
  const ctor = scope.DedicatedWorkerGlobalScope;
  if (ctor !== undefined && globalThis instanceof ctor) {
    const self = globalThis as unknown as WorkerScope;
    const state = newWorkerState();
    self.onmessage = (e) => {
      const r = handleMessage(state, e.data);
      if (r !== null) self.postMessage(r.reply, r.transfer);
    };
  }
}
