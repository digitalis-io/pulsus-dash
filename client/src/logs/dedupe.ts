/** Dedupe (T26-021, T26-022; #372): stub. */
import type { LogBuffer } from './logBuffer';

export type DedupeMode = 'off' | 'exact' | 'numbers' | 'signature';

export interface ShownSequence {
  readonly length: number;
  ordAt(i: number): number;
  hitAt(i: number): boolean;
  gapBefore(i: number): number;
  countAt(i: number): number;
}

const EMPTY: ShownSequence = {
  length: 0,
  ordAt: () => 0,
  hitAt: () => true,
  gapBefore: () => 0,
  countAt: () => 1,
};

export function sameLine(_mode: Exclude<DedupeMode, 'off'>, _a: string, _b: string): boolean {
  return false;
}

export function heldSequence(_b: LogBuffer): ShownSequence {
  return EMPTY;
}

export function matchSequence(_ords: ArrayLike<number>, _n: number): ShownSequence {
  return EMPTY;
}

export class DedupeIndex {
  readonly hidden = 0;
  readonly version = 0;
  constructor(readonly mode: Exclude<DedupeMode, 'off'>) {}
  step(_buffer: LogBuffer, _input: ShownSequence, _rows: number): boolean {
    return true;
  }
  view(): ShownSequence {
    return EMPTY;
  }
}
