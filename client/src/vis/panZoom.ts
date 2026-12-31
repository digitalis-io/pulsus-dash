/** Zoom and pan of a picture on a canvas. */

/** `s` px a unit; the middle of the whole is `px`, `py` px right of and below the canvas's. */
export interface View {
  readonly s: number;
  readonly px: number;
  readonly py: number;
}

/** A part of the picture, in units. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Frame {
  /** The canvas, CSS px. */
  readonly w: number;
  readonly h: number;
  /** What stands over its edges, px: a fit stays between. */
  readonly pad: readonly [top: number, right: number, bottom: number, left: number];
  /** The whole, in units. */
  readonly size: readonly [x: number, y: number];
  /** `x`: only sideways; `py` is 0 and heights never change. */
  readonly axes: 'both' | 'x';
  /** The scale's limits. With `whole` the whole is the least. A fit may go below `least`. */
  readonly least: number;
  readonly most: number;
  /** `whole`: the view stays inside the picture, a soft pan gives a little. */
  readonly edge: 'free' | 'whole';
  /** Where a step zooms about, canvas px; without it the middle of what the pads leave. */
  readonly middle?: readonly [x: number, y: number];
}

const still: View = { s: 1, px: 0, py: 0 };

export const inside = (v: View, _f: Frame): View => v;
export const zoomAt = (v: View, _factor: number, _x: number, _y: number, _f: Frame): View => v;
export const pan = (v: View, _dx: number, _dy: number, _f: Frame, _soft?: boolean): View => v;
export const unsoft = (v: View, _f: Frame): View => v;
export const rangeOf = (_v: View, _f: Frame): readonly [number, number] => [0, 1];
export const viewOf = (_from: number, _to: number, _f: Frame): View => still;
export const fitTo = (_rect: Rect, _f: Frame): View => still;
export const wholeOf = (_f: Frame): View => still;
export const xOf = (x: number, _v: View, _f: Frame): number => x;
export const yOf = (y: number, _v: View, _f: Frame): number => y;
