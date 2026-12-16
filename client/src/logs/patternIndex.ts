/** Stub (#377 tests first). */
import type { LogBuffer } from './logBuffer';

export const PATTERN_MAX = 10_000;
export const SPARK_BINS = 60;

export interface PatternWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

export interface IndexedPattern {
  readonly id: number;
  readonly template: string;
  readonly total: number;
  readonly bins: Uint32Array;
}

export function binOf(tsNs: bigint, w: PatternWindow): number {
  void tsNs;
  void w;
  return -1;
}

export class PatternIndex {
  readonly other: number = 0;
  readonly lines: number = 0;
  readonly complete: boolean = false;
  readonly version: number = 0;
  readonly heldBytes: number = 0;

  constructor(max?: number) {
    void max;
  }

  step(buffer: LogBuffer, window: PatternWindow, rows: number): boolean {
    void buffer;
    void window;
    void rows;
    return true;
  }

  prune(buffer: LogBuffer): void {
    void buffer;
  }

  patterns(): readonly IndexedPattern[] {
    return [];
  }

  takeFreed(): string[] {
    return [];
  }
}
