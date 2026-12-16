/** Stub (tests first, #379): replaced by the implementation. */
export interface ScrollPos {
  readonly index: number;
  readonly offset: number;
}
export interface RowHeights {
  readonly length: number;
  heightAt(i: number): number;
  readonly uniformPx?: number;
}
export const OVERSCAN = 10;
export const LATCH_MS = 300;
export const MOMENTUM_TAU_MS = 325;
export const MOMENTUM_MIN = 0.02;
export const WHEEL_GLIDE_PX = 72;
export const SCROLLBAR_PX = 12;
export const THUMB_MIN_PX = 24;
export const MOMENTUM_WINDOW_MS = 100;
const ZERO: ScrollPos = { index: 0, offset: 0 };
export function endPos(_h: RowHeights, _vp: number): ScrollPos {
  return ZERO;
}
export function movePos(
  p: ScrollPos,
  _dy: number,
  _h: RowHeights,
  _vp: number,
): { pos: ScrollPos; moved: number } {
  return { pos: p, moved: 0 };
}
export function layoutRows(
  _p: ScrollPos,
  _vp: number,
  _h: RowHeights,
): { first: number; end: number; tops: Float64Array; above: number } {
  return { first: 0, end: 0, tops: new Float64Array(0), above: 0 };
}
export function fractionOf(_p: ScrollPos, _h: RowHeights): number {
  return 0;
}
export function posAtFraction(_f: number, _h: RowHeights, _vp: number): ScrollPos {
  return ZERO;
}
export function shiftForEviction(p: ScrollPos, _removedBefore: number): ScrollPos {
  return p;
}
export class Momentum {
  done = true;
  constructor(_v0: number) {
    this.done = true;
  }
  step(_dtMs: number): number {
    return 0;
  }
}
export function wheelPixels(_e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, _vp: number): number {
  return 0;
}
export function canScroll(_el: HTMLElement, _sign: 1 | -1): boolean {
  return false;
}
