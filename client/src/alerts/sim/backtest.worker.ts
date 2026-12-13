import type { ShardPart, ShardRange, SimRule } from './types';

export type ToWorker =
  | {
      readonly t: 'load';
      readonly gen: number;
      readonly range: ShardRange;
      readonly startMs: number;
      readonly stepMs: number;
      readonly n: number;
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
}

export function newWorkerState(): WorkerState {
  return { gen: -1 };
}

export function handleMessage(
  _s: WorkerState,
  _m: ToWorker,
): { readonly reply: FromWorker; readonly transfer: Transferable[] } | null {
  return null;
}
