/** Stub (tests first, #174). */
import type { VisOptions } from '../api/types';
import type { Completeness } from '../data/decode';
import { EMPTY_COVERAGE, type Coverage, type Reducer, type StatTile } from '../data/frames';
import type { StatSpec, SummaryFacts, Unit } from '../engine/api';
import type { ExploreResult } from './autovis';
import type { Capped, PanelRows, Sort } from './reduce';
import type { Thresholds } from './thresholds';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

export interface StatPlan {
  readonly spec: StatSpec;
  readonly data: { readonly kind: 'stats'; readonly tiles: readonly StatTile[]; readonly coverage: Coverage };
  readonly all: readonly StatTile[];
  readonly layout: 'single' | 'grid';
  readonly notice: string | null;
  readonly coverage: Coverage;
  readonly rows: PanelRows;
  readonly facts: SummaryFacts;
}

export function statTiles(
  _r: ExploreResult,
  _base: ExploreResult | null,
  _o: { reducer: Reducer; sort: Sort; thresholds: Thresholds | null; legendFormat: string | null },
): StatTile[] {
  return [];
}

export function capTiles(all: readonly StatTile[]): Capped<StatTile> {
  return { drawn: [...all], kept: { min: false, max: false, worst: 0 } };
}

export function statTextMode(
  _m: StatSpec['textMode'],
  _n: number,
): 'value' | 'valueAndName' | 'name' {
  return 'value';
}

export function statDelta(
  _v: number,
  _b: number | null,
  _q: Completeness | null,
): { text: string | null; reason: string | null; note: string | null } {
  return { text: null, reason: null, note: null };
}

export function statPlan(
  _r: NonString,
  o: {
    readonly title: string;
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
    readonly base: NonString | null;
  },
): StatPlan {
  return {
    spec: { kind: 'stat', title: o.title, unit: o.unit },
    data: { kind: 'stats', tiles: [], coverage: EMPTY_COVERAGE },
    all: [],
    layout: 'single',
    notice: null,
    coverage: EMPTY_COVERAGE,
    rows: { columns: [], rows: [] },
    facts: { subject: o.title, current: null, change: null, extent: null, baselineRatio: null },
  };
}
