import type { FiguresContext } from '../core/figures';
import type { BacktestData } from '../core/simulate';
import type { SeriesFrame } from '../../data/frames';
import type { FromWorker, ToWorker } from './backtest.worker';
import type { SimResult, SimRule } from './types';

export const MAIN_THREAD_SAMPLES = 500_000;
export const MAX_WORKERS = 4;
export const DECIMATE_BUCKETS = 2_000;

export interface SimWorker {
  postMessage(m: ToWorker, transfer?: Transferable[]): void;
  onmessage: ((e: { readonly data: FromWorker }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  terminate(): void;
}

export interface SimEnv {
  readonly spawn?: () => SimWorker;
  readonly isolated?: boolean;
  readonly hardwareConcurrency?: number;
  readonly limit?: number;
}

export interface SimEngine {
  readonly status: 'loading' | 'ready' | 'error';
  run(rules: readonly SimRule[]): void;
  setContext(ctx: FiguresContext): void;
  frame(): Promise<readonly SeriesFrame[]>;
  subscribe(cb: () => void): () => void;
  latest(): SimResult | null;
  dispose(): void;
}

export function createSimEngine(_d: BacktestData, _env: SimEnv = {}): SimEngine {
  return {
    status: 'loading',
    run: () => undefined,
    setContext: () => undefined,
    frame: () => Promise.resolve([]),
    subscribe: () => () => undefined,
    latest: () => null,
    dispose: () => undefined,
  };
}
