/** An amount as the strength of a colour. */
import type { ThemeName } from '../engine/api';

export interface Step {
  readonly fill: string;
  readonly ink: string;
}

export const STRONGEST = 32;

export const strengthRamp = (
  _theme: ThemeName,
  _hue: string,
  _surface: string,
  _pale?: number,
): readonly Step[] => [];
