/** Gauge and bullet tile geometry (#431): stubs until the layout lands. */
import type { PlotRect, ValueRange } from '../api';

export const GAUGE_SWEEP = 0;
export const GAUGE_START = 0;
export const MIN_ARC_TILE = 0;
export const BULLET_MIN_ROW = 0;

export interface ArcGeometry {
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly stroke: number;
}

export function arcStroke(_r: PlotRect): number {
  return 0;
}

export function arcGeometry(
  _r: PlotRect,
  _o: { readonly named: boolean; readonly ring: boolean },
): ArcGeometry | null {
  return null;
}

export function valueAngle(_g: ArcGeometry, _s: ValueRange, _v: number): number {
  return 0;
}

export function bulletGrid(
  _n: number,
  _w: number,
  _h: number,
  _o: 'horizontal' | 'vertical',
): PlotRect[] {
  return [];
}
