/**
 * LogQL counts on the full step grid (T27-002, owner decision 2026-12-01). Stub.
 */
import type { SeriesFrame } from './frames';

export function isLogCountQuery(_text: string): boolean {
  return false;
}

export function onGrid(
  series: readonly SeriesFrame[],
  _startMs: number,
  _endMs: number,
  _stepMs: number,
): readonly SeriesFrame[] {
  return series;
}
