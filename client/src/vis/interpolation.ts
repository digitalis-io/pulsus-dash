/**
 * Interpolation and missing data (T27-002; #407): stubs, so the tests compile (tests first).
 */
import type { Interpolation, LineStyle, NullsStyle } from '../engine/api';

export type Pt = readonly [number, number];

export const SMOOTH_MIN_PX = 4;
export const SMOOTH_STEP_PX = 2;
export const SMOOTH_MAX_STEPS = 64;

export function interpolationOf(style: LineStyle): Interpolation {
  return style.interpolation ?? 'linear';
}

export function nullsOf(style: LineStyle): NullsStyle {
  return style.nulls ?? { mode: 'gap' };
}

export function gapAboveOf(_style: LineStyle): number | null {
  return null;
}

export function transformsMissing(_style: LineStyle): boolean {
  return false;
}

export function missingKey(_style: LineStyle): string {
  return '';
}

export function zeroNulls(vs: Float64Array): Float64Array {
  return vs;
}

export interface MissingOut {
  readonly ts: Float64Array;
  readonly top: Float64Array;
  readonly base: Float64Array | null;
  readonly raw: Float64Array;
}

export function missingData(
  ts: Float64Array,
  top: Float64Array,
  base: Float64Array | null,
  raw: Float64Array,
  _nulls: NullsStyle,
  _gapAboveMs: number | null,
): MissingOut {
  return { ts, top, base, raw };
}

export interface Seg {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export function smoothTangents(
  segs: readonly Seg[],
  _linked: readonly boolean[],
): { readonly m0: Float64Array; readonly m1: Float64Array } {
  return { m0: new Float64Array(segs.length), m1: new Float64Array(segs.length) };
}

export function smoothSteps(_dx: number): number {
  return 1;
}

export function hermite(
  y0: number,
  _y1: number,
  _m0: number,
  _m1: number,
  _dx: number,
  _s: number,
): number {
  return y0;
}

export function interpolatePieces(
  pieces: readonly (readonly Pt[])[],
  _mode: Interpolation,
): readonly (readonly Pt[])[] {
  return pieces;
}

export interface BandJoin {
  readonly x0: number;
  readonly x1: number;
  readonly t0: number;
  readonly t1: number;
  readonly b0: number;
  readonly b1: number;
}

export function interpolateJoins(
  joins: readonly BandJoin[],
  _mode: Interpolation,
): readonly BandJoin[] {
  return joins;
}
