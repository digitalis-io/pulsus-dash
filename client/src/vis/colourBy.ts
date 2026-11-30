/** Colour by (T30): stub, implemented with #484. */
import type { AxisSpec, ThemeName, ThresholdLine } from '../engine/api';
import type { VisOptions } from '../api/types';
import type { Thresholds } from './thresholds';

export type ColourSource = 'series' | 'value' | 'thresholds';
export interface ColourBy {
  readonly d2: ColourSource;
  readonly d3: ColourSource;
  readonly axis: 'left' | 'right';
}
export type AxisScale =
  | { readonly kind: 'linear' }
  | { readonly kind: 'log'; readonly base: number }
  | { readonly kind: 'symlog'; readonly constant: number };

export function resolveColourBy(
  _o: VisOptions | undefined,
  _th: Thresholds | null,
  _axes: readonly AxisSpec[],
  _forced: boolean,
): ColourBy {
  return { d2: 'series', d3: 'series', axis: 'left' };
}
export function bandPatternsOf(
  _o: VisOptions | undefined,
  _th: Thresholds | null,
  _forced: boolean,
): boolean {
  return false;
}
export function rampCoord(_v: number, _s: AxisScale, _d: { lo: number; hi: number }): number {
  return 0;
}
export function bandOf(
  _v: number,
  _lines: readonly ThresholdLine[],
  _direction: 'above' | 'below',
): string {
  return 'ok';
}
export function oklabOf(_hex: string): [number, number, number] {
  return [0, 0, 0];
}
export function valueRampLut(_theme: ThemeName): Uint8Array {
  return new Uint8Array(1024);
}
export function rampGradientStops(
  _theme: ThemeName,
  _n: number,
): { offset: number; colour: string }[] {
  return [];
}
