/** Stub. */
import type { FieldMapping } from '../api/types';

export type FieldMatch = FieldMapping['match'];

export function parseMatch(_text: string, _texts: boolean): FieldMatch | null {
  return null;
}

export function matchText(_m: FieldMatch, _number: (v: number) => string = String): string {
  return '';
}
