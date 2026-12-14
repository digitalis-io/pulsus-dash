/** Stub (#526 part B, tests first). */
import type { AlertPaint, PlotRect, ThresholdState, TimeWindow } from '../api';

export interface UnderRect {
  readonly kind: 'area' | 'tint';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly state: ThresholdState;
  readonly alpha: number;
}

export function tintRects(
  _plot: PlotRect,
  _window: TimeWindow,
  _tint: AlertPaint['tint'],
): { x: number; width: number; state: ThresholdState }[] {
  return [];
}

export function alertUnderRects(
  _plot: PlotRect,
  _window: TimeWindow,
  _y: (v: number) => number,
  _paint: AlertPaint,
): UnderRect[] {
  return [];
}
