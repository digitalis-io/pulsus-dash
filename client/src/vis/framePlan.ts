/**
 * The `<ChartFrame>` spec and data for every vis × result kind (plan #63 §4.3; SRF-030): when
 * `data` is not null, `validateFrameData(spec, data) === null`; when it is null no frame is
 * mounted and the card shows the notice. Isolating a series keeps only that series on line, bars
 * and stat; on a heatmap it keeps the full view's axis and fills only that series' row.
 */
import { atStepStart, type FrameData, type ScalarFrame, type SeriesFrame } from '../data/frames';
import type { VisKind, VisSpec } from '../engine/api';
import { MAX_STEPS } from '../data/step';
import { MAX_SERIES } from '../engine/canvas2d/limits';
import type { ExploreResult } from './autovis';
import { histogramBuckets, isHistogram, isolateBucket } from './histogram';
import { withSeriesColours } from './distinctColours';
import type { PanelUnits } from './units';
import { STATE_DEFAULTS } from './valueMappings';

export type FramePlan =
  | { readonly spec: VisSpec; readonly data: FrameData; readonly notice: null }
  | { readonly spec: VisSpec; readonly data: null; readonly notice: 'noBuckets' }
  | { readonly spec: VisSpec; readonly data: null; readonly notice: 'tooManyTimestamps' }
  /** The answer has no series (#888); whether it is all of the answer is for the caller to know. */
  | { readonly spec: VisSpec; readonly data: null; readonly notice: 'noData' }
  | { readonly spec: null; readonly data: null; readonly notice: 'string' }
  /** A geomap is planned by `vis/geo/plan.ts` (T24-088; #234 Part 3 §4.7). */
  | { readonly spec: null; readonly data: null; readonly notice: 'geomap' };

/**
 * The most values `commonGrid` allocates (series × distinct timestamps): every drawable series on
 * a grid of the most steps a range query has (review r2 #3).
 */
export const MAX_GRID_CELLS = MAX_SERIES * MAX_STEPS;

/** The key of a scalar drawn as a series (matches `KEY_PATTERN`). */
export const SCALAR_KEY = '0000000000000000';

/** A scalar as a one-point series, for the line and bars overrides. */
export function scalarSeries(s: ScalarFrame): SeriesFrame {
  return {
    key: SCALAR_KEY,
    labels: {},
    timestamps: Float64Array.of(s.timestampMs),
    values: Float64Array.of(s.value),
  };
}

/** Whether the series table offers row isolation (plan #63 D-ISO). */
function sameTimestamps(a: Float64Array, b: Float64Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * `series` on one grid (`bars`, §4.3): unchanged when they already share their timestamps, else
 * each on the sorted union of all timestamps with NaN where it has no sample. `null` when that grid
 * would pass `MAX_GRID_CELLS` (series × distinct timestamps); nothing is allocated for it then.
 */
export function commonGrid(series: readonly SeriesFrame[]): readonly SeriesFrame[] | null {
  const first = series[0];
  if (first === undefined || series.every((s) => sameTimestamps(s.timestamps, first.timestamps))) {
    return series;
  }
  const all = new Set<number>();
  for (const s of series) for (const t of s.timestamps) all.add(t);
  if (all.size * series.length > MAX_GRID_CELLS) return null;
  const grid = Float64Array.from(all).sort();
  const at = new Map<number, number>();
  grid.forEach((t, i) => at.set(t, i));
  return series.map((s) => {
    const values = new Float64Array(grid.length).fill(NaN);
    s.timestamps.forEach((t, i) => {
      const k = at.get(t);
      if (k !== undefined) values[k] = s.values[i] ?? NaN;
    });
    return { ...s, timestamps: grid, values };
  });
}

/** A bar chart isolates nothing: its table selects instead (#173 Part 3b §4.4). */
export function canIsolate(vis: VisKind | null, r: ExploreResult): boolean {
  if (vis === 'barchart') return false;
  return r.kind === 'series' && vis !== null && (vis !== 'heatmap' || isHistogram(r.series));
}

/**
 * Series read at moments, for a state timeline: the grid's last point can lie ahead of `asOfMs`, the end of a window
 * up to now, and what it has was read then, so it has that time (#857).
 */
function readBy(series: readonly SeriesFrame[], asOfMs = Infinity): readonly SeriesFrame[] {
  return series.map((s) => {
    const n = s.timestamps.length;
    if (!((s.timestamps[n - 1] ?? 0) > asOfMs && (s.timestamps[n - 2] ?? 0) < asOfMs)) return s;
    const timestamps = s.timestamps.slice();
    timestamps[n - 1] = asOfMs;
    return { ...s, timestamps };
  });
}

/**
 * `units` are the panel's resolved units (`panelUnits`, T22-015): `value` on line, bars and stat,
 * the heatmap's bucket bounds `value` and its counts `count`.
 */
export function framePlan(
  vis: VisKind,
  r: ExploreResult,
  o: {
    readonly isolatedKey: string | null;
    readonly title: string;
    readonly units: PanelUnits;
    /** The values cover their step (`perStep`, or a rate the server applied): a state timeline's (#857). */
    readonly perStep?: boolean;
    /** Without a series the axes are drawn all the same: an alert's chart has its lines on them. */
    readonly emptyAxes?: boolean;
    /** The caller settles the colours, after those that its panel chose (`withSeriesColours`). */
    readonly ownColours?: boolean;
  },
): FramePlan {
  // A geomap is planned by `vis/geo/plan.ts` (T24-088), never here.
  if (vis === 'geomap') return { spec: null, data: null, notice: 'geomap' };
  if (r.kind === 'string') return { spec: null, data: null, notice: 'string' };
  // A bar chart is planned by `vis/barchart.ts` (ADR-0028): Explore draws it from its model, and
  // this line plan only carries the unit of the Inspector's origin.
  // A bar gauge likewise (`vis/bargauge.ts`, ADR-0047), a pie (`vis/pie.ts`, #175), and a histogram,
  // planned by its panel's worker (T21-016, ADR-0045).
  if (vis === 'barchart' || vis === 'bargauge' || vis === 'pie' || vis === 'histogram') {
    return framePlan('line', r, o);
  }
  // A gauge and a bullet are planned by `vis/gauge.ts` (ADR-0057) from the panel's options and
  // thresholds; without them (Explore stores neither, so its auto vis is never a bullet) a value
  // draws as a stat.
  if (vis === 'gauge' || vis === 'bullet') return framePlan('stat', r, o);
  const { title } = o;
  const unit = o.units.value;
  const heat: VisSpec = { kind: 'heatmap', title, unit, countUnit: o.units.count };
  let spec: VisSpec =
    vis === 'bars'
      ? { kind: 'bars', title, unit, stacking: 'normal', categoryLabel: '', categoryOrder: [] }
      : vis === 'heatmap'
        ? heat
        : vis === 'line'
          ? // ADR-0036: a line chart is shaded (the engines draw it under 1–4 series only).
            { kind: 'line', title, unit, area: true }
          : vis === 'stateTimeline'
            ? { kind: 'stateTimeline', title, unit, ...STATE_DEFAULTS }
            : { kind: vis, title, unit };
  if (r.kind === 'scalar') {
    switch (vis) {
      case 'stat':
        return { spec, data: { kind: 'scalar', scalar: r.scalar }, notice: null };
      case 'line':
      case 'bars':
      case 'stateTimeline':
        return { spec, data: { kind: 'series', series: [scalarSeries(r.scalar)] }, notice: null };
      case 'heatmap':
        return { spec, data: null, notice: 'noBuckets' };
    }
  }
  if (r.series.length === 0 && o.emptyAxes !== true) return { spec, data: null, notice: 'noData' };
  const isolated =
    o.isolatedKey === null ? undefined : r.series.find((s) => s.key === o.isolatedKey);
  if (vis !== 'heatmap') {
    const shown = isolated === undefined ? r.series : [isolated];
    // Among all of them, so that one on its own keeps its colour.
    if (o.ownColours !== true) spec = withSeriesColours(spec, r.series);
    const series = vis === 'bars' ? commonGrid(shown) : shown;
    if (series === null) return { spec, data: null, notice: 'tooManyTimestamps' };
    // A bar stands over the step that ends at its point (#849).
    if (spec.kind === 'bars' && r.stepMs !== null) {
      const data = { kind: 'series', series: atStepStart(series, r.stepMs) } as const;
      return { spec: { ...spec, stepMs: r.stepMs }, data, notice: null };
    }
    // The state timeline's gap threshold is the query step (T21-004, T21 §5).
    if (vis === 'stateTimeline' && r.stepMs !== null) {
      const { stepMs } = r;
      if (o.perStep === true) {
        const placed = atStepStart(series, stepMs);
        return { spec, data: { kind: 'series', series: placed, stepMs }, notice: null };
      }
      const read = readBy(series, r.asOfMs);
      const at = r.asOfMs === undefined ? {} : { asOfMs: r.asOfMs };
      return { spec, data: { kind: 'series', series: read, stepMs, ...at }, notice: null };
    }
    return { spec, data: { kind: 'series', series }, notice: null };
  }
  // A column stands over the step that ends at its sample, as a bar does (#857).
  const cells = r.stepMs === null ? r.series : atStepStart(r.series, r.stepMs);
  const heatmap =
    isolated === undefined ? histogramBuckets(cells) : isolateBucket(cells, isolated.key);
  if (heatmap === null) return { spec, data: null, notice: 'noBuckets' };
  return { spec, data: { kind: 'heatmap', heatmap }, notice: null };
}
