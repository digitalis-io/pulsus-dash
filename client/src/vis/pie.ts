/** Stub (tests first, #175). */
import type { VisOptions } from '../api/types';
import type { Completeness } from '../data/decode';
import { EMPTY_COVERAGE, type CategoryRow, type Coverage, type Mark } from '../data/frames';
import type { PieSpec, SummaryFacts, Unit } from '../engine/api';
import type { ExploreResult } from './autovis';
import type { BarchartModel } from './barchart';
import type { PanelRows } from './reduce';
import type { Thresholds } from './thresholds';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

export const OTHER_PIE_KEY = 'other:pie';

export type PieGuard =
  { readonly kind: 'pie' } | { readonly kind: 'bars'; readonly notice: string };

export function pieGuard(_all: readonly Mark[]): PieGuard {
  return { kind: 'pie' };
}

export interface PieModel {
  readonly spec: PieSpec;
  readonly all: readonly CategoryRow[];
  readonly label: string | null;
  readonly duplicates: number;
  readonly conflicts: number;
  readonly query: Completeness;
  readonly result: NonString;
}

export type PiePlan =
  | { readonly kind: 'pie'; readonly model: PieModel }
  | { readonly kind: 'bars'; readonly model: BarchartModel; readonly notice: string };

export function piePlan(
  r: NonString,
  o: {
    readonly title: string;
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
  },
): PiePlan {
  return {
    kind: 'pie',
    model: {
      spec: {
        kind: 'pie',
        title: o.title,
        unit: o.unit,
        donut: true,
        labels: 'percent',
        ghost: false,
        anomaly: false,
      },
      all: [],
      label: null,
      duplicates: 0,
      conflicts: 0,
      query: r.completeness,
      result: r,
    },
  };
}

export interface PieFit {
  readonly spec: PieSpec;
  readonly radius: number;
  readonly data: {
    readonly kind: 'categories';
    readonly categories: CategoryRow[];
    readonly coverage: Coverage;
  };
  readonly coverage: Coverage;
  readonly rows: PanelRows;
  readonly facts: SummaryFacts;
}

export function fitPie(
  m: PieModel,
  _size: { readonly width: number; readonly height: number },
): PieFit {
  return {
    spec: m.spec,
    radius: 0,
    data: { kind: 'categories', categories: [], coverage: EMPTY_COVERAGE },
    coverage: EMPTY_COVERAGE,
    rows: { columns: [], rows: [] },
    facts: { subject: '', current: null, change: null, extent: null, baselineRatio: null },
  };
}
