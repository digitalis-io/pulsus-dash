/**
 * What makes a complete answer "No data" (#888, VIZ-151): no series at all on any kind, or on a line
 * or bars, whose axes would stand empty, no finite value (a histogram: no value). The tiles, state timelines and the rest
 * say themselves what a series without a value is.
 */
import type { DataVisKind } from '../api/types';
import { tp } from '../boards/t';
import type { ExploreResult } from './autovis';

/** `series`: the answer has none; `values`: it has some, without a finite value. */
export type NoDataReason = 'series' | 'values';

export function noDataOf(vis: DataVisKind, r: ExploreResult): NoDataReason | null {
  if (r.kind === 'string') return null;
  if (r.kind === 'series' && r.series.length === 0) return 'series';
  // A histogram counts what it can't place (an infinite value): only NaN is nothing to it.
  if (vis === 'histogram') {
    return r.kind === 'series' && !r.series.some((s) => s.values.some((v) => !Number.isNaN(v)))
      ? 'values'
      : null;
  }
  if (vis !== 'line' && vis !== 'bars') return null;
  const finite =
    r.kind === 'scalar'
      ? Number.isFinite(r.scalar.value)
      : r.series.some((s) => s.values.some(Number.isFinite));
  return finite ? null : 'values';
}

/** The line under "No data". */
export function noDataDetail(why: NoDataReason): string {
  return tp(why === 'series' ? 'panel.noData.range' : 'panel.noData.values');
}
