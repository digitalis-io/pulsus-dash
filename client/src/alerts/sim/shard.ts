import type { FiguresContext, Figures } from '../core/figures';
import type { BacktestData, Prepared } from '../core/simulate';
import type { ShardPart, ShardRange, SimRule } from './types';

export class ShardCache {}

export function simulateShard(
  _p: Prepared,
  _rule: SimRule,
  _r: ShardRange,
  _cache: ShardCache,
): ShardPart {
  return { spans: new Float64Array(0), markers: new Float64Array(0), outbox: new Float64Array(0), simulated: -1 };
}

export function mergeFigures(
  _parts: readonly ShardPart[],
  _d: BacktestData,
  _ctx: FiguresContext,
): Figures {
  return { fired: -1, markers: [], spans: [], matched: null, incidents: null, unmatchedFirings: 0, medianLeadMs: null, pagesPerMonth: null };
}
