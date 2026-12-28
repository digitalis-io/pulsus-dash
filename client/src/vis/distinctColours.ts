/** Stub: the tests come first. */
import type { VisSpec } from '../engine/api';
import type { Coloured } from '../engine/canvas2d/seriesColour';

export function withDistinct<M extends Coloured>(marks: readonly M[]): M[] {
  return [...marks];
}

export function withSeriesColours(
  spec: VisSpec,
  _shown: readonly Coloured[],
  _held?: readonly Coloured[],
): VisSpec {
  return spec;
}

export function coloursOn(_spec: VisSpec): Readonly<Record<string, number>> | undefined {
  return undefined;
}
