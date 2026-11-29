/** The styled fill (T27-003, T27-004; #405): stub, implemented in the next commits. */
import type { FillStyle, PlotRect, ThresholdLine, ThresholdState, TimeWindow } from '../api';

export type Pt = readonly [number, number];
export type Poly = readonly Pt[];

export function clipRect(poly: Poly, r: PlotRect): Pt[] {
  void poly;
  void r;
  return [];
}

export function bandPolygons(
  ts: Float64Array,
  top: Float64Array,
  base: Float64Array | null,
  w: TimeWindow,
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
): Pt[][] {
  void [ts, top, base, w, plot, domain];
  return [];
}

export function hueShift(hex: string, deg: number): string {
  void deg;
  return hex;
}

export const HUE_TURN = 12;

export interface FillPaint {
  readonly top: { readonly colour: string; readonly alpha: number };
  readonly bottom: { readonly colour: string; readonly alpha: number };
}

export function fillPaint(
  fill: Exclude<FillStyle, 'auto' | null>,
  colour: string,
  alphaMul: number,
): FillPaint {
  void [fill, alphaMul];
  return { top: { colour, alpha: 1 }, bottom: { colour, alpha: 1 } };
}

export function stepState(
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
  v: number,
): ThresholdState | null {
  void [lines, direction, v];
  return null;
}

export function schemePieces(
  polys: readonly Poly[],
  lines: readonly ThresholdLine[],
  direction: 'above' | 'below',
  plot: PlotRect,
  domain: { readonly min: number; readonly max: number },
): { readonly poly: Pt[]; readonly state: ThresholdState | null }[] {
  void [polys, lines, direction, plot, domain];
  return [];
}
