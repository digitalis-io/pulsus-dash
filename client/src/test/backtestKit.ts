/**
 * Backtest UI test support (#673 §5): a frame summary with a given value axis, and a simulation
 * engine whose results the test publishes. Test support only; nothing in the app imports it.
 */
import type { SeriesFrame } from '../data/frames';
import type { FrameSummary } from '../engine/api';
import type { FiguresContext } from '../alerts/core/figures';
import type { SimEngine } from '../alerts/sim/pool';
import type { SimResult, SimRule } from '../alerts/sim/types';

/** A line summary over a 400 × 200 plot at (40, 10) with the value axis [min, max]. */
export function summaryOf(min: number, max: number, fromMs = 0, toMs = 1): FrameSummary {
  return {
    kind: 'line',
    geo: null,
    seriesTotal: 1,
    seriesShown: 1,
    fromMs,
    toMs,
    min,
    max,
    last: max,
    plot: { x: 40, y: 10, width: 400, height: 200 },
    valueAxis: { min, max, manual: false },
    thresholdLabels: [],
    eventLabels: [],
  };
}

/** A simulation engine that records its runs and publishes what the test gives it. */
export class FakeSim implements SimEngine {
  status: SimEngine['status'] = 'ready';
  readonly runs: (readonly SimRule[])[] = [];
  readonly contexts: FiguresContext[] = [];
  private result: SimResult | null = null;
  private readonly subs = new Set<() => void>();
  disposed = false;
  constructor(private readonly series: readonly SeriesFrame[] = []) {}
  run(rules: readonly SimRule[]): void {
    this.runs.push(rules);
  }
  setContext(ctx: FiguresContext): void {
    this.contexts.push(ctx);
  }
  frame(): Promise<readonly SeriesFrame[]> {
    return Promise.resolve(this.series);
  }
  subscribe(cb: () => void): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }
  latest(): SimResult | null {
    return this.result;
  }
  dispose(): void {
    this.disposed = true;
  }
  /** Publishes `r` as the latest result. */
  publish(r: SimResult): void {
    this.result = r;
    for (const cb of this.subs) cb();
  }
}
