/** Stub (tests first, #170). */
import type { HealthState, RunFacts, TimeWindow, Unit, ValueMapping } from '../../engine/api';
import type { PartFacts, DisplayColour } from '../../engine/api';
import type { SeriesFrame } from '../../data/frames';
import type { CATEGORY_PATTERNS } from '../../engine/patterns';

export type Pattern = (typeof CATEGORY_PATTERNS)[number] | 'solid' | 'grid' | 'hatch';
export interface Part extends PartFacts {
  readonly sample: number | null;
}
export interface Run extends RunFacts {
  readonly series: number;
  readonly key: string;
  readonly parts: readonly Part[];
  readonly colour: DisplayColour;
  readonly pattern: Pattern;
  readonly other: boolean;
  readonly noData: boolean;
}
export type Mark =
  | { readonly kind: 'run'; readonly run: Run }
  | {
      readonly kind: 'reduction';
      readonly facts: RunFacts;
      readonly runs: readonly Run[];
      readonly ticks: readonly { readonly x: number; readonly state: HealthState }[];
      readonly glyphs: readonly { readonly x: number; readonly state: HealthState }[];
    };
export interface Hit {
  readonly selected: Part;
  readonly selectedRun: Run;
  readonly displayed: RunFacts;
  readonly reason: 'covers' | 'reduced';
}

export function coverage(
  _s: SeriesFrame,
  _m: readonly ValueMapping[],
  _stepMs: number,
  _w: TimeWindow,
  _unit?: Unit,
): Part[] {
  return [];
}
export function stateRuns(
  _panelId: string,
  _s: readonly SeriesFrame[],
  _m: readonly ValueMapping[],
  _stepMs: number,
  _w: TimeWindow,
  _unit?: Unit,
): Run[] {
  return [];
}
export function reduceRow(
  _panelId: string,
  _row: readonly Run[],
  _w: TimeWindow,
  _plotPx: number,
): Mark[] {
  return [];
}
export function hitTest(_marks: readonly Mark[], _atMs: number): Hit | null {
  return null;
}
export function reductionText(_marks: readonly (readonly Mark[])[]): string | null {
  return null;
}
export function listsOf(_m: Mark): { texts: readonly string[]; members: readonly unknown[] } {
  return { texts: [], members: [] };
}
export function segmentOf(_key: string, _atMs: number, _h: Hit, _marks: readonly Mark[]): unknown {
  return null;
}
