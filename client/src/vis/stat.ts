/**
 * The stat plan (T22 §4.1, §6.1; ADR-0051, #174): the tiles of a result, reduced, named, sorted,
 * with their states and the baseline run's values by key, capped at 64 (T22-006), the effective
 * layout and text (a `single` stat of several series is a grid, with a notice), the sparklines'
 * fixed value axis (`resolveBounds`), the coverage, the table rows and the summary facts. Pure, the
 * main thread; the engine draws the `stats` frame it gives.
 */
import type { PanelVis, VisOptions } from '../api/types';
import type { FieldSources } from './fields';
import { statOptions } from '../boards/options';
import type { Completeness } from '../data/decode';
import { MAX_STAT_TILES, type Coverage, type Reducer, type StatTile } from '../data/frames';
import type { StatSpec, SummaryFacts, Unit, ValueRange } from '../engine/api';
import { t } from '../i18n/t';
import type { ExploreResult } from './autovis';
import { zeroNulls } from './interpolation';
import {
  capMarks,
  categoryCoverage,
  effectiveLabel,
  markNames,
  panelRows,
  reducedSeries,
  resolveBounds,
  sortMarks,
  summaryFacts,
  type Capped,
  type PanelRows,
  type Sort,
} from './reduce';
import { stateOf, type Thresholds } from './thresholds';

export { statTextMode } from '../engine/canvas2d/statLayout';
export { statDelta, type StatDelta } from './statDelta';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

/** The most tiles a stat draws (T22-006). */
export const STAT_CAP = MAX_STAT_TILES;

export interface StatPlan {
  /** The title is the caller's; `textMode` is the effective one (`value` promoted in a grid). */
  readonly spec: StatSpec;
  /** The drawn tiles, in sort order. */
  readonly data: {
    readonly kind: 'stats';
    readonly tiles: readonly StatTile[];
    readonly coverage: Coverage;
  };
  /** Every tile before the cap, sorted. */
  readonly all: readonly StatTile[];
  /** `grid` whenever more than one tile is drawn. */
  readonly layout: 'single' | 'grid';
  /** `N series: shown as a grid` (with names) when a `single` stat has several; else null. */
  readonly notice: string | null;
  readonly coverage: Coverage;
  readonly rows: PanelRows;
  readonly facts: SummaryFacts;
  /** The baseline run's completeness; null without a baseline run. */
  readonly baseline: Completeness | null;
}

/** The tiles with the T22-003 merge counts (`tilesOf`; the gauge and bullet plans read them). */
export interface Tiles {
  readonly tiles: StatTile[];
  readonly duplicates: number;
  readonly conflicts: number;
}

export function tilesOf(
  r: ExploreResult,
  base: ExploreResult | null,
  o: {
    readonly reducer: Reducer;
    readonly sort: Sort;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
  },
): Tiles {
  const cur = reducedSeries(r, o.reducer);
  const prev = base === null ? null : reducedSeries(base, o.reducer);
  const baseByKey = new Map<string, number>();
  if (prev !== null) prev.series.forEach((s, i) => baseByKey.set(s.key, prev.values[i] ?? NaN));
  // Names as the bar chart's (T22-004): the effective label, disambiguated, then the final pass.
  const label = effectiveLabel(cur.series, '');
  const names = markNames(cur.series, label, [], o.legendFormat);
  const range = r.kind === 'series' && r.source === 'range';
  // A count's sparkline draws a step with no sample as 0 (T27-002); the value keeps its reducer.
  const count = r.kind === 'series' && r.countLike === true;
  const tiles = cur.series.map((s, i): StatTile => {
    const value = cur.values[i] ?? NaN;
    return {
      key: s.key,
      labels: s.labels,
      name: names[i] ?? '',
      value,
      state: stateOf(o.thresholds, value),
      baseline: baseByKey.get(s.key) ?? null,
      anomaly: null,
      spark: range
        ? { timestamps: s.timestamps, values: count ? zeroNulls(s.values) : s.values }
        : null,
    };
  });
  return { tiles: sortMarks(tiles, o.sort), duplicates: cur.duplicates, conflicts: cur.conflicts };
}

/**
 * The tiles of `r` (T22 §5.2 `statTiles`): duplicates merged in `r` and `base` (T22-003); one tile
 * per key with its reduced value (an instant sample as is), name (T22-004), state (`stateOf`), the
 * base run's value for the same key (else null) and, for a range result, its merged series as the
 * sparkline; sorted by `o.sort`.
 */
export function statTiles(
  r: ExploreResult,
  base: ExploreResult | null,
  o: {
    readonly reducer: Reducer;
    readonly sort: Sort;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
  },
): StatTile[] {
  return tilesOf(r, base, o).tiles;
}

/** The tiles drawn of `all` (T22-006): `capMarks` at 64, keeping min, max and the worst. */
export function capTiles(all: readonly StatTile[]): Capped<StatTile> {
  return capMarks(all, STAT_CAP);
}

/** The finite sparkline samples of `tiles`, or their values when none has a sparkline. */
function sampled(tiles: readonly StatTile[]): number[] {
  const out: number[] = [];
  for (const x of tiles) {
    if (x.spark === null) {
      if (Number.isFinite(x.value)) out.push(x.value);
      continue;
    }
    for (const v of x.spark.values) if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/** [min, max] of `vs`; [0, 0] when empty. */
function autoRange(vs: readonly number[]): ValueRange {
  if (vs.length === 0) return { min: 0, max: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (const v of vs) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

/**
 * The stat plan of `r` (T22 §4.1): `statOptions`, the tiles with `base`'s values, the cap, the
 * effective layout and text, the fixed value axis when `min` or `max` is set (over the drawn
 * tiles' sparkline samples, ADR-0022), the samples outside it, the coverage, the rows and the
 * facts. `o.options` is never changed: a promoted `value` text lives on the spec only.
 */
export function statPlan(
  r: NonString,
  o: {
    readonly title: string;
    /** The resolved value unit (`panelUnits(…, 'stat', rateApplied).value`, T22-015). */
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
    readonly base: NonString | null;
    /** The panel's field configuration and its fields' sources (#421); absent = none. */
    readonly fields?: { readonly vis: PanelVis; readonly sources: FieldSources };
  },
): StatPlan {
  const so = statOptions(o.options);
  const t3 = tilesOf(r, o.base, {
    reducer: so.reducer,
    sort: so.sort,
    thresholds: o.thresholds,
    legendFormat: o.legendFormat,
  });
  const all = t3.tiles;
  const capped = capTiles(all);
  const drawn = capped.drawn;
  const n = all.length;
  const several = n > 1;
  const promoted = several && so.textMode === 'value';
  const notice =
    so.layout === 'single' && several ? t(promoted ? 'stat.gridNamed' : 'stat.grid', { n }) : null;
  const samples = sampled(drawn);
  const valueRange =
    so.min === undefined && so.max === undefined
      ? undefined
      : resolveBounds(so.min, so.max, autoRange(samples));
  const outside =
    valueRange === undefined
      ? 0
      : samples.filter((v) => v < valueRange.min || v > valueRange.max).length;
  const baseline = o.base?.completeness ?? null;
  const coverage = categoryCoverage({
    all,
    capped,
    query: r.completeness,
    baseline,
    outside,
    duplicates: t3.duplicates,
    conflicts: t3.conflicts,
  });
  const instant = so.queryType === 'instant';
  const spec: StatSpec = {
    kind: 'stat',
    title: o.title,
    unit: o.unit,
    colourMode: so.colourMode,
    textMode: promoted ? 'valueAndName' : so.textMode,
    graphMode: so.graphMode === 'none' || instant ? 'none' : 'sparkline',
    orientation: so.orientation,
    ...(valueRange === undefined ? {} : { valueRange }),
    ...(so.baselineOffset === null || o.base === null ? {} : { baselineOffset: so.baselineOffset }),
  };
  return {
    spec,
    data: { kind: 'stats', tiles: drawn, coverage },
    all,
    layout: several ? 'grid' : 'single',
    notice,
    coverage,
    rows: panelRows('stat', all, drawn, o.unit),
    facts: summaryFacts('stat', o.title, r, all, o.unit, baseline),
    baseline,
  };
}
