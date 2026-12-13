/** The burn windows of T16-041 (#684 §3.2). Stub: not yet implemented. */
import type { BacktestData } from './simulate';
import type { Condition } from './types';

export function burnScores(_values: Float64Array, _c: Condition, _out: Float64Array): void {}

export function burnData(d: BacktestData, _c: Condition): BacktestData {
  return d;
}

export function windowOf(d: BacktestData): BacktestData {
  return d;
}
