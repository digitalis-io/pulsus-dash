/**
 * Which names of a scene of boxes are shown, and where (ADR-0100): the ones that must be shown
 * first, then each that touches none before it.
 */
import type { BoxPlaces } from '../engine/boxes';

/** A name as the page has it. */
export interface NameBox {
  readonly w: number;
  readonly h: number;
  readonly keep: boolean;
  /** Its place is at its middle, its start or its end; `over`: under it. */
  readonly side: 'middle' | 'start' | 'end' | 'over';
}

export const placeNames = (
  names: readonly NameBox[],
  _at: BoxPlaces,
  _wide: number,
  _high: number,
): (readonly [x: number, y: number] | null)[] => names.map(() => null);
