/**
 * The bar gauge's plan (T22-028 to T22-030, ADR-0047): `bargaugeModel` computes every row and the
 * shared scale once per result and options, without a size; `fitBargauge` caps the rows for the
 * measured cell (2 000 virtualised rows horizontally, the columns the width holds vertically) and
 * gives the frame's spec and data, the coverage, the table view's rows and the summary facts.
 */
import type { VisOptions } from '../api/types';
import type { Completeness } from '../data/decode';
import {
  EMPTY_COVERAGE,
  type CategoryRow,
  type Coverage,
  type FrameData,
  type State,
} from '../data/frames';
import type { BargaugeSpec, SummaryFacts, Unit, ValueRange } from '../engine/api';
import type { Measure } from '../engine/canvas2d/text';
import type { ExploreResult } from './autovis';
import type { PanelRows } from './reduce';
import type { Thresholds } from './thresholds';

/** The most rows a bar gauge draws (T22-029): virtualised; past it `capMarks` keeps the signal. */
export const BARGAUGE_CAP = 2000;

export interface BargaugeModel {
  /** The scale resolved over every row (T22-028); the title is set per call. */
  readonly spec: BargaugeSpec;
  /** `categoryRows(…).rows`, sorted (`worst` included). */
  readonly all: readonly CategoryRow[];
  readonly label: string | null;
  readonly duplicates: number;
  readonly conflicts: number;
  readonly query: Completeness;
  /** No baseline run: a bar gauge has no ghost. */
  readonly baseline: null;
  readonly thresholds: Thresholds | null;
  /** The input, kept for `summaryFacts`. */
  readonly result: Exclude<ExploreResult, { kind: 'string' }>;
}

export type BargaugeFit =
  | {
      readonly notice: null;
      readonly cap: number;
      readonly spec: BargaugeSpec;
      readonly data: Extract<FrameData, { kind: 'categories' }>;
      readonly coverage: Coverage;
      readonly rows: PanelRows;
      readonly facts: SummaryFacts;
    }
  | {
      readonly notice: 'tooSmall';
      readonly cap: number;
      readonly text: string;
      readonly coverage: Coverage;
      readonly rows: PanelRows;
      readonly facts: SummaryFacts;
    };

/** `worst` (T22-028): the worst state first, then the value descending (NaN last), name, key. */
export function sortWorst(rows: readonly CategoryRow[]): CategoryRow[] {
  // Stub (tests first).
  return [...rows];
}

/**
 * The shared scale (T22-028): `resolveBounds(min, max, auto)`, auto [0, or the least value when
 * negative; `niceMax`].
 */
export function bargaugeScale(
  rows: readonly CategoryRow[],
  thresholds: Thresholds | null,
  unit: Unit,
  bounds: { readonly min: number | undefined; readonly max: number | undefined },
): ValueRange {
  // Stub (tests first).
  void rows;
  void thresholds;
  void unit;
  void bounds;
  return { min: 0, max: 1 };
}

export function bargaugeModel(
  r: Exclude<ExploreResult, { kind: 'string' }>,
  o: {
    readonly title: string;
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    readonly legendFormat?: string | null;
  },
): BargaugeModel {
  // Stub (tests first).
  return {
    spec: {
      kind: 'bargauge',
      title: o.title,
      unit: o.unit,
      orientation: 'horizontal',
      mode: 'basic',
      track: false,
      scale: { min: 0, max: 1 },
    },
    all: [],
    label: null,
    duplicates: 0,
    conflicts: 0,
    query: r.completeness,
    baseline: null,
    thresholds: o.thresholds,
    result: r,
  };
}

/** The table view's and CSV's rows (T22-030): `name, value, min, max, state, drawn`. */
export function bargaugeRows(
  all: readonly CategoryRow[],
  drawn: readonly CategoryRow[],
  scale: ValueRange,
): PanelRows {
  // Stub (tests first).
  void all;
  void drawn;
  void scale;
  return { columns: [], rows: [] };
}

export function fitBargauge(
  m: BargaugeModel,
  size: { readonly width: number; readonly height: number },
  measure: Measure,
): BargaugeFit {
  // Stub (tests first).
  void m;
  void size;
  void measure;
  return {
    notice: 'tooSmall',
    cap: 0,
    text: '',
    coverage: EMPTY_COVERAGE,
    rows: { columns: [], rows: [] },
    facts: { subject: '', current: null, change: null, extent: null, baselineRatio: null },
  };
}

/**
 * The LCD segments of a row (T22-030): 4 px segments with 2 px gaps along a `trackPx` track; each
 * lit one (its centre at or below the value) takes the state of its own scale position, an unlit
 * one is null (the track).
 */
export function lcdStates(spec: BargaugeSpec, trackPx: number, value: number): (State | null)[] {
  // Stub (tests first).
  void spec;
  void trackPx;
  void value;
  return [];
}
