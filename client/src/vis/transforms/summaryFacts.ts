/** Stub (tests first, #170). */
import type { SummaryFacts, TimeWindow } from '../../engine/api';
import type { Run } from './stateRuns';

export function summaryFacts(
  title: string,
  _rows: readonly Run[],
  _w: TimeWindow,
  _name?: (key: string) => string,
): SummaryFacts {
  return { subject: title, current: null, change: null, extent: null, baselineRatio: null };
}
