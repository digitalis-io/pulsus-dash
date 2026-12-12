/**
 * The backtest simulation (#578 §3.2, §4.2, §4.3; ALR-011): the rule's state machine over fetched
 * series, as the evaluator would have stepped them.
 */
import type { CoreRule, Result, Transition } from './types';

/** One joined series: NaN = no point. `past` is v(t − over) at the same index (change rules). */
export interface BacktestSeries {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly values: Float64Array;
  readonly past: Float64Array | null;
}

/** The joined backtest data: `n` ticks from `startMs`, `stepMs` apart. */
export interface BacktestData {
  readonly startMs: number;
  readonly stepMs: number;
  readonly n: number;
  readonly series: readonly BacktestSeries[];
  readonly truncated: boolean;
}

/** One instance's records: `series` is the series index, −1 the placeholder. */
export interface SimRun {
  readonly series: number;
  readonly records: readonly Transition[];
}

export interface Simulation {
  readonly runs: readonly SimRun[];
}

/** The data with its 64-tick block summaries. */
export interface Prepared {
  readonly data: BacktestData;
}

/** One tick's input to one instance (the naive simulation's). */
export interface SimInput {
  readonly series: number;
  readonly t: number;
  readonly result: Result;
}

export function prepare(d: BacktestData): Prepared {
  return { data: d };
}

export function simulate(_p: Prepared, _rule: CoreRule): Simulation {
  return { runs: [] };
}

export function simulateNaive(_d: BacktestData, _rule: CoreRule): Simulation {
  return { runs: [] };
}

/** Every tick's inputs in tick order, each tick's instances in run order (§4.2). */
export function tickInputs(_d: BacktestData): SimInput[] {
  return [];
}
