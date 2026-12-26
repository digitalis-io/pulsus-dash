/**
 * Auto-vis (plan #63 §4.2; VIZ-065 Table 5-13 rows 5, 6, 7, 9, 11, 13, 14; SRF-030; row 7's bullet
 * by #430, T22-031): the vis the Explore
 * page and a board panel draw a result with, unless the URL's or the panel's `vis` overrides it.
 * The first matching row wins; a row picks only a kind in `available` (#173 Part 2).
 */
import type { Completeness, InstantResult, RangeFrame } from '../data/decode';
import type { ScalarFrame, SeriesFrame } from '../data/frames';
import type { ValueMapping, VisKind as SeamVisKind } from '../engine/api';
import { matchMapping } from './valueMappings';

/**
 * The kinds the auto-vis table and Explore choose from: every seam kind but the geomap, which only
 * a board panel names (T24-099 row 8 is part E step 2; #234 Part 1).
 */
export type VisKind = Exclude<SeamVisKind, 'geomap'>;
/**
 * The kinds auto-vis can choose: the seam kinds, the DOM table (row 13, #413) and the bullet (row
 * 7, #430, T22-031). A caller gets `table` or `bullet` only when its `available` set holds it, so
 * the other callers keep `VisKind`.
 */
export type AutoKind = VisKind | 'table' | 'bullet';
import { isHistogram } from './histogram';

/** A query result as the Explore page shows it. */
export type ExploreResult =
  | {
      readonly kind: 'series';
      /** A range result is gridded by the BFF; an instant result is not. */
      readonly source: 'range' | 'instant';
      readonly series: readonly SeriesFrame[];
      readonly stepMs: number | null;
      readonly completeness: Completeness;
      /**
       * A LogQL count of log lines on the full grid (`LogsResult.countLike`): a line draws a step
       * with no sample as 0 unless the panel sets `nulls` (T27-002). Absent: not a count.
       */
      readonly countLike?: true;
      /**
       * The window's end, when the newest values were read then (`asOf`): those of the grid's last point, at or up
       * to a step after it (#857). Absent: they are of a time after a fixed window.
       */
      readonly asOfMs?: number;
    }
  | { readonly kind: 'scalar'; readonly scalar: ScalarFrame; readonly completeness: Completeness }
  | { readonly kind: 'string'; readonly value: string; readonly completeness: Completeness };

/**
 * `r` over a window that ends at `toMs`, with the time its newest values were read when that is the window's end: the
 * window is one up to now (`toNow`, whenever it is asked for), or the grid has a point just there. Decided once, kept
 * by every plan of the answer.
 */
export function asOf(r: ExploreResult, toMs: number, toNow: boolean): ExploreResult {
  if (r.kind !== 'series') return r;
  return toNow || r.series.some((s) => s.timestamps.at(-1) === toMs) ? { ...r, asOfMs: toMs } : r;
}

/** Frames on a range grid: a PromQL range result, a log volume or a LogQL metric answer. */
export function fromRange(r: RangeFrame & { readonly countLike?: true }): ExploreResult {
  return {
    kind: 'series',
    source: 'range',
    series: r.series,
    stepMs: r.stepMs,
    completeness: r.completeness,
    ...(r.countLike === true ? { countLike: true as const } : {}),
  };
}

export function fromInstant(r: InstantResult): ExploreResult {
  switch (r.kind) {
    case 'series':
      return {
        kind: 'series',
        source: 'instant',
        series: r.series,
        stepMs: null,
        completeness: r.completeness,
      };
    case 'scalar':
      return { kind: 'scalar', scalar: r.scalar, completeness: r.completeness };
    case 'string':
      return { kind: 'string', value: r.value, completeness: r.completeness };
  }
}

export interface AutoVis<K extends AutoKind = VisKind> {
  readonly vis: K | null;
  /** The Table 5-13 row that chose `vis`. */
  readonly rule: 5 | 6 | 7 | 9 | 11 | 13 | 14 | null;
}

/**
 * The kinds a board's `auto` panel chooses from (the default set): the bar chart is chosen in the
 * editor, so a stored `auto` panel never switches (T22 §4.5, owner; `legacyAuto`, #237).
 */
export const SHIPPED_VIS: ReadonlySet<VisKind> = new Set<VisKind>([
  'line',
  'bars',
  'heatmap',
  'stat',
]);

/**
 * Explore's set (#173 Part 3b, #170, #175): the default set, the bar chart, the pie and the state
 * timeline, so rows 9 and 11 can fire there. A board's stored `auto` panel keeps the default set and
 * never switches (T22 §4.5, owner): these kinds are chosen in the editor there.
 */
export const EXPLORE_VIS: ReadonlySet<VisKind> = new Set<VisKind>([
  ...SHIPPED_VIS,
  'barchart',
  'pie',
  'stateTimeline',
  // T22-031: Explore stores no threshold or target, so row 7 gives it a stat; the set has the
  // bullet as the editor's does.
  'bullet',
]);

/**
 * The panel editor's draft preview (T22-031): the default set and the bullet, so a single value
 * against a threshold or a target previews as a bullet while a stored `auto` panel, on the default
 * set, stays a stat until `legacyAuto` (#237).
 */
export const EDITOR_VIS: ReadonlySet<VisKind> = new Set<VisKind>([...SHIPPED_VIS, 'bullet']);

/**
 * The auto vis of a result. A range result is never a stat or a bullet (row 7 is "1 series, 1
 * value"): the BFF grids it, so a series with one sample is a series with gaps. Row 7 gives a bullet
 * with thresholds or a target when `available` has one (T22-031); a board's stored `auto` panel
 * passes the default set, without it, so it stays a stat until `legacyAuto` (#237). Row 11 (bar chart) needs the
 * kind in `available` (default `SHIPPED_VIS`, without it; Explore passes `EXPLORE_VIS`).
 */
export function autoVis<K extends AutoKind = VisKind>(i: {
  readonly histogram: boolean;
  readonly rateApplied: boolean;
  readonly result: ExploreResult;
  /** The panel has an explicit `options.reducer`. */
  readonly reducer?: boolean;
  /** Default `SHIPPED_VIS`. */
  readonly available?: ReadonlySet<K>;
  /** The panel's state timeline mappings (row 9); absent = none. */
  readonly mappings?: readonly ValueMapping[];
  /** A multi-query panel's results, one per ref in display order (row 13). */
  readonly refs?: readonly ExploreResult[];
  /** The panel option `parts: true` (row 11's pie, T22 §4.5). */
  readonly parts?: boolean;
  /** The planner's `partition` (row 11's pie). */
  readonly partition?: boolean;
  /** The panel has threshold steps (row 7's bullet, T22-031). */
  readonly thresholds?: boolean;
  /** The panel has an `options.target` (row 7's bullet, T22-031). */
  readonly target?: boolean;
}): AutoVis<K> {
  const pick = (vis: AutoKind, rule: AutoVis['rule']): AutoVis<K> => ({ vis: vis as K, rule });
  const r = i.result;
  if (r.kind === 'string') return { vis: null, rule: null };
  if (i.histogram && r.kind === 'series' && isHistogram(r.series)) return pick('heatmap', 5);
  if (i.rateApplied) return pick('line', 6);
  const available: ReadonlySet<AutoKind> = i.available ?? SHIPPED_VIS;
  if (
    r.kind === 'scalar' ||
    (r.source === 'instant' && r.series.length === 1 && r.series[0]?.timestamps.length === 1)
  ) {
    // T22-031 (VIZ-039): a value against a threshold or a target is a bullet where the caller's
    // set has one; else a stat. Gauge is never automatic.
    const against = i.thresholds === true || i.target === true;
    return pick(against && available.has('bullet') ? 'bullet' : 'stat', 7);
  }
  if (available.has('stateTimeline') && stateLike(r, i.mappings ?? [])) {
    return pick('stateTimeline', 9);
  }
  if (barchartRow(r, i.reducer === true)) {
    // Row 11's pie (T22 §4.5): a whole (the option or the planner's partition) of 2–6 parts.
    const whole = i.parts === true || i.partition === true;
    if (whole && available.has('pie') && pieRow(r)) return pick('pie', 11);
    if (available.has('barchart')) return pick('barchart', 11);
  }
  if (available.has('table') && tableRow(r, i.refs ?? [])) return pick('table', 13);
  return pick('line', 14);
}

const isVector = (r: ExploreResult): boolean => r.kind === 'series' && r.source === 'instant';

/**
 * Row 13, "many columns" (T22 §4.7.2): an instant vector of more than 50 series, or two or more
 * refs that each return an instant vector.
 */
function tableRow(r: Exclude<ExploreResult, { kind: 'string' }>, refs: readonly ExploreResult[]) {
  if (refs.length >= 2 && refs.every(isVector)) return true;
  return isVector(r) && r.kind === 'series' && r.series.length > ROW_11_MAX;
}

/**
 * Row 9 (T21-007): a range result with at least one finite value whose finite values all lie in
 * {0, 1}, or are all covered by the panel's mappings. Instant results never match.
 */
function stateLike(
  r: Exclude<ExploreResult, { kind: 'string' }>,
  m: readonly ValueMapping[],
): boolean {
  if (r.kind !== 'series' || r.source !== 'range') return false;
  let any = false;
  let binary = true;
  let mapped = m.length > 0;
  for (const s of r.series) {
    for (const v of s.values) {
      if (!Number.isFinite(v)) continue;
      any = true;
      if (v !== 0 && v !== 1) binary = false;
      if (mapped && matchMapping(m, v) === null) mapped = false;
      if (!binary && !mapped) return false;
    }
  }
  return any && (binary || mapped);
}

/** The most series row 11 reduces to bars (T22 §4.5). */
const ROW_11_MAX = 50;

/**
 * Row 11 (T22 §4.5): reduced categories, 2 to 50 distinct series keys, from an instant result with
 * at most one sample per series, or a range result on a panel with an explicit reducer.
 */
function barchartRow(r: Exclude<ExploreResult, { kind: 'string' }>, reducer: boolean): boolean {
  if (r.kind !== 'series') return false;
  const keys = new Set(r.series.map((s) => s.key)).size;
  if (keys < 2 || keys > ROW_11_MAX) return false;
  if (r.source === 'instant') return r.series.every((s) => s.timestamps.length <= 1);
  return reducer;
}

/** The most parts a pie draws (T22-009). */
const PIE_MAX = 6;

/**
 * Row 11's pie (T22 §4.5): at most 6 series, each one's last finite value ≥ 0 (a range is reduced
 * by `last` here; the panel's guard re-checks its own reducer), and a total above 0.
 */
function pieRow(r: Exclude<ExploreResult, { kind: 'string' }>): boolean {
  if (r.kind !== 'series' || new Set(r.series.map((s) => s.key)).size > PIE_MAX) return false;
  let total = 0;
  for (const s of r.series) {
    let v = NaN;
    for (let k = s.values.length - 1; k >= 0 && !Number.isFinite(v); k--) v = s.values[k] ?? NaN;
    if (!(v >= 0)) return false;
    total += v;
  }
  return total > 0;
}

/** The URL's `vis` key: a vis kind, or `auto`. */
export type VisParam = VisKind | 'auto';

/** The vis drawn: the URL's override, else the auto vis. */
export function chooseVis(param: VisParam, auto: AutoVis): VisKind | null {
  return param === 'auto' ? auto.vis : param;
}
