/**
 * The 3D lane labels' names (owner decision 2026-11-30, T27 §4.3): stub.
 */
import { seriesName, type FrameData, type Labels } from '../data/frames';
import type { SeriesNames } from './legendFormat';

export function shortNames(sets: readonly Labels[]): string[] {
  return sets.map((l) => seriesName(l));
}

export function laneNames(data: FrameData, names: SeriesNames | null): SeriesNames | null {
  void names;
  if (data.kind !== 'series') return null;
  return null;
}
