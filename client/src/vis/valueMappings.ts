/** Stub (tests first, #170). */
import type { MappedColour, ValueMapping } from '../engine/api';

export function matchMapping(_m: readonly ValueMapping[], _v: number | null): number | null {
  return null;
}
export function importSpecialMapping(
  _match: 'null' | 'nan' | 'true' | 'false',
  text: string,
  colour: MappedColour,
): { mapping: ValueMapping; note: string | null } {
  return { mapping: { match: { kind: 'nan' }, text, colour }, note: null };
}
