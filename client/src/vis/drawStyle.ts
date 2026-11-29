/** Draw styles (T27-001, T27-005; #406): stubs, implemented next. */
import type { SeriesFrame } from '../data/frames';
import type {
  BarStyle,
  DashStyle,
  DrawStyle,
  LineStyle,
  PlotRect,
  PointsMode,
  TimeWindow,
  ValueRange,
} from '../engine/api';

export type Pt = readonly [number, number];
export const DEFAULT_DASH: readonly [number, number] = [8, 4];
export const DEFAULT_POINT_SIZE = 5;
export const DEFAULT_BAR: BarStyle = Object.freeze({ width: 0.8, align: 'centre' });
export const LONE_BAR_SHARE = 1 / 20;
export type Stroke =
  | { readonly kind: 'none' }
  | { readonly kind: 'solid'; readonly width: number }
  | { readonly kind: 'dash'; readonly width: number; readonly on: number; readonly off: number }
  | { readonly kind: 'dot'; readonly width: number };
export interface DrawOf {
  readonly draw: DrawStyle;
  readonly width: number;
  readonly dash: DashStyle;
  readonly points: PointsMode;
  readonly pointSize: number;
  readonly negateY: boolean;
  readonly bar: BarStyle;
}
export function drawOf(_style: LineStyle): DrawOf {
  return {
    draw: 'line',
    width: 0,
    dash: null,
    points: 'never',
    pointSize: 0,
    negateY: false,
    bar: DEFAULT_BAR,
  };
}
export function strokeOf(_style: LineStyle): Stroke {
  return { kind: 'none' };
}
export function replacesStroke(_style: LineStyle): boolean {
  return false;
}
export interface SeriesPath {
  readonly pieces: readonly (readonly Pt[])[];
  readonly points: readonly Pt[];
  readonly count: number;
  readonly spanPx: number;
}
export function seriesPath(
  _ts: Float64Array,
  _vs: Float64Array,
  _w: TimeWindow,
  _plot: PlotRect,
  _domain: ValueRange,
): SeriesPath {
  return { pieces: [], points: [], count: 0, spanPx: 0 };
}
export function dashRuns(_pieces: readonly (readonly Pt[])[], _on: number, _off: number): Pt[][] {
  return [];
}
export function dotPeriod(_width: number): number {
  return 0;
}
export function dotCentres(_pieces: readonly (readonly Pt[])[], _width: number): Pt[] {
  return [];
}
export function loneCentres(_pieces: readonly (readonly Pt[])[]): Pt[] {
  return [];
}
export function showsPoints(_mode: PointsMode, _path: SeriesPath, _pointSize: number): boolean {
  return false;
}
export interface BarRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
export function barFloor(_domain: ValueRange): number {
  return NaN;
}
export function barRects(
  _ts: Float64Array,
  _vs: Float64Array,
  _base: Float64Array | null,
  _w: TimeWindow,
  _plot: PlotRect,
  _domain: ValueRange,
  _bar: BarStyle,
): BarRect[] {
  return [];
}
export function negatedSeries(series: readonly SeriesFrame[]): readonly SeriesFrame[] {
  return series;
}
