/** Stub (tests first): the histogram's table and CSV rows (#208 Part 2). */
import type { HistogramFrame } from '../../data/frames';
import type { Unit } from '../../i18n/format';
import type { TableView } from '../reduce';
import type { HistogramResult } from './histogram';

export const HIST_TABLE_COLUMNS: readonly string[] = Object.freeze([]);

export function histogramRows(
  _f: HistogramFrame,
  _o: { readonly unit: Unit; readonly cumulative: 'none' | 'cdf' | 'ecdf' },
): TableView {
  return { columns: HIST_TABLE_COLUMNS, rows: [] };
}

export function histogramNoticeRows(
  _r: Exclude<HistogramResult, { kind: 'frame' }>,
  _unit: Unit,
): TableView {
  return { columns: HIST_TABLE_COLUMNS, rows: [] };
}
