import type { AxisScale, FrameSummary } from '../engine/api';

export function valueToY(_v: number, _s: FrameSummary, _scale: AxisScale): number | null {
  return null;
}
export function yToValue(_y: number, _s: FrameSummary, _scale: AxisScale): number {
  return NaN;
}
export function snap(v: number, _span: number): number {
  return v;
}
export function stepValue(
  v: number,
  _span: number,
  _dir: 1 | -1,
  _big: boolean,
  _min = -Infinity,
  _max = Infinity,
): number {
  return v;
}
