/** Line styles (T27 §4.2, §5; #405): stub, implemented in the next commits. */
import type { VisOptions } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { LineStyle, Unit, VisSpec } from '../engine/api';

export const DEFAULT_STACK_GROUP = 'A';
export const AUTO_STYLE: LineStyle = Object.freeze({ fill: 'auto', stack: null });

export function resolveStyle(o: VisOptions | undefined): LineStyle {
  void o;
  return AUTO_STYLE;
}

export function resolveStyles(
  _kind: 'line',
  options: VisOptions | undefined,
  overrides: ReadonlyMap<string, Partial<LineStyle>>,
  keys: readonly string[],
): ReadonlyMap<string, LineStyle> {
  void overrides;
  return new Map(keys.map((k) => [k, resolveStyle(options)]));
}

export function styleOf(spec: VisSpec): LineStyle {
  void spec;
  return AUTO_STYLE;
}

export interface StackedFrame {
  readonly series: readonly SeriesFrame[];
  readonly bases: readonly (Float64Array | null)[];
  readonly raw: readonly Float64Array[];
  readonly percent: boolean;
}

export function stackSeries(
  series: readonly SeriesFrame[],
  styles: (key: string) => LineStyle,
): StackedFrame {
  void styles;
  return { series, bases: series.map(() => null), raw: series.map((s) => s.values), percent: false };
}

export function axisUnitOf(spec: VisSpec): Unit {
  return spec.unit;
}

export function stackedOf(series: readonly SeriesFrame[], style: LineStyle): StackedFrame {
  return stackSeries(series, () => style);
}
