/** Gauge and bullet plans (#430): stubs until the model lands. */
import type { VisOptions } from '../api/types';
import type { Coverage, StatTile } from '../data/frames';
import type { Unit, ValueRange } from '../engine/api';
import type { State } from '../theme/stateEncoding';
import type { ExploreResult } from './autovis';
import type { Thresholds } from './thresholds';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

export interface GaugeBand {
  readonly from: number;
  readonly to: number;
  readonly state: Exclude<State, 'unknown'>;
}

export interface VsTarget {
  readonly text: string;
  readonly tone: State | 'secondary';
}

export interface GaugeTileModel {
  readonly tile: StatTile;
  readonly band: number;
  readonly vsTarget: VsTarget | null;
}

export interface GaugePlanOf<S> {
  readonly spec: S;
  readonly bands: readonly GaugeBand[];
  readonly data: {
    readonly kind: 'stats';
    readonly tiles: readonly StatTile[];
    readonly coverage: Coverage;
  };
  readonly tiles: readonly GaugeTileModel[];
  readonly layout: 'single' | 'grid';
  readonly coverage: Coverage;
}

export function gaugeScale(
  _values: Iterable<number>,
  _o: {
    readonly unit: Unit;
    readonly min: number | undefined;
    readonly max: number | undefined;
    readonly target: number | null;
    readonly thresholds: Thresholds | null;
  },
): ValueRange {
  return { min: 0, max: 0 };
}

export function gaugeBands(_t: Thresholds | null, _scale: ValueRange): GaugeBand[] {
  return [];
}

export function bandAt(_bands: readonly GaugeBand[], _v: number): number {
  return -1;
}

export function bandAlpha(_kind: 'gauge' | 'bullet', _b: GaugeBand, _current: boolean): number {
  return 0;
}

export function vsTarget(
  _v: number,
  _target: number | null,
  _t: Thresholds | null,
): VsTarget | null {
  return null;
}

interface PlanInput {
  readonly title: string;
  readonly unit: Unit;
  readonly options: VisOptions | undefined;
  readonly thresholds: Thresholds | null;
  readonly legendFormat: string | null;
  readonly base: NonString | null;
}

const EMPTY: Coverage = {
  total: 0,
  drawn: 0,
  keptMin: false,
  keptMax: false,
  keptWorst: 0,
  omittedWorst: 0,
  outside: 0,
  duplicates: 0,
  conflicts: 0,
  query: { truncated: false, warnings: [] },
  baseline: null,
} as unknown as Coverage;

export function gaugePlan(
  _r: NonString,
  _o: PlanInput,
): GaugePlanOf<{ kind: 'gauge'; scale: ValueRange; bands: boolean }> {
  return {
    spec: { kind: 'gauge', scale: { min: 0, max: 0 }, bands: false },
    bands: [],
    data: { kind: 'stats', tiles: [], coverage: EMPTY },
    tiles: [],
    layout: 'single',
    coverage: EMPTY,
  };
}

export function bulletPlan(
  _r: NonString,
  _o: PlanInput,
): GaugePlanOf<{
  kind: 'bullet';
  scale: ValueRange;
  target: number | null;
  orientation: 'horizontal' | 'vertical';
}> {
  return {
    spec: { kind: 'bullet', scale: { min: 0, max: 0 }, target: null, orientation: 'horizontal' },
    bands: [],
    data: { kind: 'stats', tiles: [], coverage: EMPTY },
    tiles: [],
    layout: 'single',
    coverage: EMPTY,
  };
}
