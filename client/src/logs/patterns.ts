/**
 * The patterns view's pure parts (T26-045 to T26-049), in the lazy `PatternList` chunk: the sort
 * orders, the sparkline path, the summary line and a row's text.
 */
import type { PatternBaseline, PatternRow, PatternStatus, PatternsResult } from '../api/types';
import type { PatternSort } from './patternMode';

export function sortPatterns<T extends { template: string; total: number; status?: PatternStatus }>(
  rows: readonly T[],
  _sort: PatternSort,
): T[] {
  return [...rows];
}

export function sparkPath(_bins: readonly number[]): { line: string; area: string } | null {
  return null;
}

export function summaryText(
  _r: Extract<PatternsResult, { kind: 'patterns' }>,
  _b: PatternBaseline,
): string {
  return '';
}

export function rowText(_p: PatternRow): string {
  return '';
}
