/**
 * The minimap's model (T26 §5.1; T26-001 to T26-004): the shown list as a `MinimapSource`, its
 * error density per bin, the bar length of a bin, the row under a point and the viewport box.
 */
import type { LogBuffer } from './logBuffer';

/** Bins at most: one per device pixel row of the strip (T26-002). */
export const MINIMAP_MAX_BINS = 2048;

export interface MinimapSource {
  /** Rows of the shown list. */
  readonly length: number;
  /** Errors among the lines rows [i0, i1) represent. */
  errorsIn(i0: number, i1: number): number;
  /** Lines rows [i0, i1) represent (i1 − i0 in L1). */
  linesIn(i0: number, i1: number): number;
  /** The first error row ≥ i (dir 1) or the last ≤ i (dir −1); null when none. */
  nextError(i: number, dir: 1 | -1): number | null;
}

export function heldSource(_b: LogBuffer): MinimapSource {
  return { length: 0, errorsIn: () => 0, linesIn: () => 0, nextError: () => null };
}

export function matchSource(
  _b: LogBuffer,
  _ords: ArrayLike<number>,
  _n: number,
): MinimapSource {
  return { length: 0, errorsIn: () => 0, linesIn: () => 0, nextError: () => null };
}

export function minimapBins(_src: MinimapSource, _bins: number): Float32Array {
  return new Float32Array(0);
}

export function barLength(_d: number, _dmax: number, _trackPx: number): number {
  return 0;
}

export function rowAtY(_y: number, _heightPx: number, _n: number): number {
  return 0;
}

export function boxOf(
  _top: number,
  _visible: number,
  _n: number,
  _heightPx: number,
): { y: number; h: number } {
  return { y: 0, h: 0 };
}
