/** Stub (#288): the line filter, implemented in the next commit. */
import type { LogBuffer } from './logBuffer';

export interface LineMatcher {
  readonly text: string;
  readonly test: (line: string) => boolean;
}

export function lineMatcher(_text: string): LineMatcher | null {
  return { text: '', test: () => false };
}

export function narrows(_prev: LineMatcher, _next: LineMatcher): boolean {
  return false;
}

export class LineFilterIndex {
  readonly ords: readonly number[] = [];
  readonly complete: boolean = false;
  readonly scanned: number = 0;
  constructor(readonly matcher: LineMatcher) {}
  static refine(prev: LineFilterIndex, _matcher: LineMatcher): LineFilterIndex {
    return prev;
  }
  step(_buffer: LogBuffer, _rows: number): boolean {
    return false;
  }
}
