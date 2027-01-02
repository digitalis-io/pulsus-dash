/**
 * The board panel run's query key and what a panel shows (plan #64 §3.1, §4.2). The key carries the
 * inputs the panel sends (ADR-0021: never a planned text) and, outside its head, the step and the
 * resolved window, so a time change, a zoom or a relative refresh is a new key whose placeholder is
 * the previous result (§4.3). A frame view carries the panel's thresholds (as seam lines on line and
 * bars, ADR-0022) and legend mode, and its result for the legend rows and local isolation (plan
 * #64 Part B §3.8). A LogQL panel (plan #67 §3.4) is a stream view of its pager, a frame of its
 * metric answer, or the log volume by level for Bars. A saved bar chart is a category view of its
 * `barchartModel` (plan #173 Part 3b §4.1); the key's last element is its baseline offset.
 */
import type { RunAt } from '../vis/useComparisonLayers';
import type { Api } from '../api/Api';
import type { DataPanelSpec, PatternBaseline, PlannedQuery } from '../api/types';
import type { Completeness, VolumeResult } from '../data/decode';
import type { FrameData, SeriesFrame } from '../data/frames';
import type { Diagnostic } from '../editor/lang/types';
import type { HistogramSpec, TimeWindow, VisSpec } from '../engine/api';
import type { HistogramOptions } from '../vis/transforms/histogram';
import { emptyVolume, volumePlan } from '../explore/logsRun';
import { seriesColourOf } from '../engine/canvas2d/seriesColour';
import { seriesRows, type SeriesRow } from '../explore/seriesRows';
import { errorView, refusalText } from '../explore/statusText';
import { t } from '../i18n/t';
import {
  autoVis,
  chooseVis,
  EDITOR_VIS,
  fromRange,
  type ExploreResult,
  type VisKind,
} from '../vis/autovis';
import { barchartModel, type BarchartModel } from '../vis/barchart';
import { piePlan, type PieModel, type PiePlan } from '../vis/pie';
import { bargaugeModel, type BargaugeModel } from '../vis/bargauge';
import { sideAlone } from '../vis/madeUp';
import { framePlan, type FramePlan } from '../vis/framePlan';
import { noDataDetail, noDataOf, type NoDataReason } from '../vis/noData';
import { statPlan, type StatPlan } from '../vis/stat';
import {
  hasOwnStyles,
  implicitNulls,
  plainOf,
  resolveStyle,
  seriesSide,
  ZERO_NULLS,
} from '../vis/style';
import { withDistinctTiles, withSeriesColours } from '../vis/distinctColours';
import { resolveColourBy } from '../vis/colourBy';
import { resolveTooltip } from '../vis/tooltip';
import { bulletPlan, gaugePlan, type BulletPlan, type GaugePlan } from '../vis/gauge';
import { hasThresholds, stepsInForce, thresholdLines, type Thresholds } from '../vis/thresholds';
import { panelUnits, type PanelUnits } from '../vis/units';
import { stateOptions } from '../vis/valueMappings';
import type { DedupeMode } from '../logs/dedupe';
import type { LogPager, LogPagerState } from '../logs/logPager';
import type { LogMode } from '../logs/patternMode';
import { isAnswered } from './isAnswered';
import type { PanelRun } from './usePanelRun';
import { panelLegend, type PanelLegend } from './legend';
import { tp } from './t';
import { histogramOptions } from './options';
import { axisSpecs } from './axes';
import { fieldsActive, type FieldSources } from '../vis/fields';
import type { PlanFields } from '../vis/tileFields';
import { defaultSources, onRight, renamedInput, withFields } from './panelFields';

export { withFields } from './panelFields';

type StreamSeries = NonNullable<LogPagerState['series']>;

/** What a panel key runs: PromQL's two routes, or a LogQL frame (plan #67 §3.1). */
export type PanelRunKind = 'range' | 'instant' | 'logs-bars' | 'logs-frame';

/**
 * A baseline run's result, `'pending'` while it is still out (the value shows without it, #828), or
 * `'failed'`.
 */
export type Baseline = ExploreResult | 'pending' | 'failed';

/** The baseline's result, once it has answered with values; else null. */
export function baselineResult(b: Baseline | undefined): NonString | null {
  return b === undefined || typeof b === 'string' || b.kind === 'string' ? null : b;
}

/** A tile plan's `comparison` input: nothing when the baseline answered or none runs. */
function comparisonOf(b: Baseline | undefined): { readonly comparison?: 'out' | 'failed' } {
  return typeof b === 'string' ? { comparison: b === 'failed' ? 'failed' : 'out' } : {};
}

export interface PanelOutcome {
  /** The queryKey it was fetched under (§3.5). */
  readonly key: readonly unknown[];
  /** LogQL: `fromLogqlPlanned(probe.planned)`. */
  readonly planned: PlannedQuery;
  readonly result: ExploreResult;
  /** LogQL only: the probe's answer kind. */
  readonly logKind?: 'streams' | 'series';
  /** `bars` on a log query. */
  readonly volume?: VolumeResult;
  /** The baseline run (T22-012); absent: none. */
  readonly baseline?: Baseline;
  /**
   * The fetch in flight has this value and only its baseline is out (#828): `sent`, or refused and
   * `waiting` to be sent again. `baseline` is `'pending'` then, or still the `'failed'` shown before.
   * `left`: that fetch was dropped, and the next one has no value yet.
   */
  readonly comparing?: 'sent' | 'waiting' | 'left';
  /** Store-backed (#304 §4.1): the held span a line frame draws; `result` is the visible slice. */
  readonly held?: ExploreResult;
  /** Store-backed: the visible grid, the line's auto-fit window (§A.3). */
  readonly fit?: TimeWindow;
  /** Store-backed: the scope epoch of the identity it was assembled under (§4.5). */
  readonly scope?: string;
  /** Store-backed: 1 every visible bucket at the view's step; 0 a fill (Part B). */
  readonly rank?: 0 | 1;
  /** A line frame fades from the rank 0 fill it replaces (Part B §4.3, ADR-0039). */
  readonly transition?: 'crossfade';
  /** Requests for the window are still out (a fill, or a merge with one): nothing in it is not yet "No data" (#888). */
  readonly partial?: true;
  /** A merge without the single values (scalars, strings) that some of its queries answered (#888). */
  readonly leftOut?: true;
  /** Store-backed: the visible part's identity (`Assembled.vsig`). */
  readonly vsig?: string;
  /**
   * The producing ref and rate of each field (#421, T28-002, T22-017): a multi-query panel's;
   * absent = every field of ref A with `planned.rateApplied`.
   */
  readonly sources?: FieldSources;
}

/**
 * A LogQL stream panel's pager and its session controls (plan #67 §3.1), which start from the
 * saved display (#298), and the saved row labels and level display.
 */
export interface PanelStream {
  readonly pager: LogPager | null;
  readonly state: LogPagerState | null;
  readonly wrap: boolean;
  /** The saved row labels (#298). */
  readonly rowLabels: readonly string[];
  /** The saved level display (#298). */
  readonly level: 'tag' | 'none';
  readonly setWrap: (w: boolean) => void;
  /** The minimap (T26-010): the saved start (on by default), a viewer's change kept for the
   *  session. */
  readonly minimap: boolean;
  readonly setMinimap: (on: boolean) => void;
  /** Prettify JSON (T26-009, T26-010): the saved start (off by default), as the minimap. */
  readonly prettify: boolean;
  readonly setPrettify: (on: boolean) => void;
  /** Dedupe (T26-021, T26-025): the saved start (off by default), as the minimap. */
  readonly dedupe: DedupeMode;
  readonly setDedupe: (m: DedupeMode) => void;
  /** Show (T26-040, T26-051): the saved start (Lines by default), as the minimap. */
  readonly mode: LogMode;
  readonly setMode: (m: LogMode) => void;
  /** The patterns baseline (T26-051): the saved start (7 days earlier by default), as the minimap. */
  readonly patternBaseline: PatternBaseline;
  readonly setPatternBaseline: (b: PatternBaseline) => void;
  /** The patterns route (T26-041). */
  readonly patternsApi: Pick<Api, 'queryPatterns'>;
  readonly setDirection: (d: 'backward' | 'forward') => void;
  /** Drift's Run again. */
  readonly rerun: () => void;
}

export interface Resolved {
  /** The panel text as saved (or the editor's run text, §4.4); sent raw. */
  readonly text: string;
  /** JSON of `panelVars(text, vars)`: `[name, value]` pairs sorted by name. */
  readonly vars: string;
  /** The query's data interval (ADR-0092); absent: 15 s. */
  readonly scrapeMs?: number | undefined;
}

export type PanelView =
  | {
      readonly kind: 'message';
      readonly state: PanelState;
      readonly text: string;
      /** `noData`: the smaller line under the text; absent: none. */
      readonly detail?: string;
      /** `noData`: a stat's own text for no value, as large as one. */
      readonly large?: true;
    }
  | { readonly kind: 'loading' }
  | { readonly kind: 'stream'; readonly stream: PanelStream & { readonly pager: LogPager } }
  | {
      readonly kind: 'error';
      readonly text: string;
      readonly detail: string;
      readonly narrow: boolean;
    }
  | {
      readonly kind: 'frame';
      /** Line and bars: with `thresholds` = `thresholdLines(…, spec.unit)` when the panel has them. */
      readonly spec: VisSpec;
      readonly data: FrameData;
      readonly vis: VisKind;
      /** For the legend rows and local isolation. */
      readonly result: ExploreResult;
      /** The resolved units (`panelUnits` on `vis`, T22-015): isolation re-plans with them. */
      readonly units: PanelUnits;
      /** The thresholds in force of the panel, or of a stat's, gauge's or bullet's one tile (`stepsInForce`). */
      readonly thresholds: Thresholds | null;
      /** `panelLegend(panel.vis)`: table, hidden, or a list with its placement and value (#295). */
      readonly legend: PanelLegend;
      /** `panel.vis.legendFormat ?? null`: the series' shown names (#204). */
      readonly legendFormat: string | null;
      /** The log volume by level (a LogQL Bars panel on a log query, plan #67 §3.4). */
      readonly volume?: true;
      /** A state timeline's values cover their step (#857): the isolated series is planned alike. */
      readonly perStep?: true;
      /** A store-backed line (#304 §4.1): the held span `data` is planned from, and its fit. */
      readonly held?: ExploreResult;
      readonly fit?: TimeWindow;
      /** Held spans not fresh for the view, hatched (#304 §4.3). */
      readonly stale?: readonly TimeWindow[];
      /** A new answer is loading (`run.fetching`): a refresh's follow waits for it. */
      readonly fetching?: true;
      /** #69 Part 1 §4.5: the panel query at another window (the 3D comparison layers). */
      readonly compare?: RunAt;
      /** `run.runScope`: the comparison layers' query scope. */
      readonly compareScope?: string;
      /** A stat's plan (ADR-0051, #174): its tiles, coverage, rows and facts. */
      readonly stat?: PanelStat;
      /** Some series use other units than their axis (#421, T27-006): the header note. */
      readonly unitsNote?: true;
    }
  | {
      /** A saved bar chart (plan #173 Part 3b §4.1): `data-panel-state` `frame`. */
      readonly kind: 'category';
      readonly model: BarchartModel;
      /** The baseline run failed: the bars draw without a ghost, with the note. */
      readonly baselineFailed: boolean;
      readonly lang: 'promql' | 'logql';
      /** A pie planned as bars by its guard (T22-009, #175): `N parts: shown as bars`. */
      readonly notice?: string;
    }
  /** A saved pie (T22 §4.1, #175): `data-panel-state` `frame`, `data-panel-vis` `pie`. */
  | { readonly kind: 'pie'; readonly model: PieModel; readonly lang: 'promql' | 'logql' }
  | {
      /** A saved bar gauge (#415, ADR-0047): `data-panel-state` `frame`. */
      readonly kind: 'bargauge';
      readonly model: BargaugeModel;
      readonly lang: 'promql' | 'logql';
    }
  /** A geomap panel (plan #234 Part 3 §4.7): its host plans the run, loading and error included. */
  | {
      readonly kind: 'geomap';
      /** Its map is up and the complete answer has no series (#888). */
      readonly noData?: true;
    }
  /**
   * A table panel (#414, T22 §4.7): its body builds the model from each ref's own run (the join
   * needs them apart), loading and error included.
   */
  | {
      readonly kind: 'table';
      /** The complete answer has no rows (#888). */
      readonly noData?: true;
    }
  /**
   * A saved histogram (#208, T21 §5): its series go to the panel's worker with the options
   * (T21-016); `data-panel-state` `frame`.
   */
  | {
      readonly kind: 'histogram';
      readonly spec: HistogramSpec;
      readonly options: HistogramOptions;
      readonly series: readonly SeriesFrame[];
      readonly source: 'instant' | 'range';
      readonly query: Completeness;
      readonly lang: 'promql' | 'logql';
    };

/** What a stat panel shows besides its frame (T22 §4.1, ADR-0051). */
export interface PanelStat {
  /** Every tile before the cap, sorted (the header's state and the table view). */
  readonly all: StatPlan['all'];
  readonly layout: StatPlan['layout'];
  readonly coverage: StatPlan['coverage'];
  readonly rows: StatPlan['rows'];
  readonly facts: StatPlan['facts'];
  /** The baseline run failed: the tiles draw without a delta, with the note (T22-012). */
  readonly baselineFailed: boolean;
}

/** The most rows a panel legend shows (plan #64 Part B §4.5). */
export const LEGEND_ROWS = 50;

export type PanelState =
  | 'empty'
  | 'variable'
  /** A referenced variable's selection is over 200 values or 65 536 bytes (plan #289 §4.2). */
  | 'variableTooMany'
  /** Only a newer version of the page knows a referenced variable (board spec v40 on): no query. */
  | 'variableNewer'
  | 'variablePattern'
  /** All of a referenced variable is its listed values, and there are none (#888 A3f): shown as "No data". */
  | 'variableEmpty'
  | 'notMetric'
  | 'logs'
  /** A kind this version does not draw yet (`PENDING_KINDS`, plan #173 Part 1): no query. */
  | 'kindUnavailable'
  | 'refused'
  | 'langFailed'
  | 'noBuckets'
  /** The complete answer has nothing to draw (#888, VIZ-151). */
  | 'noData'
  | 'tooManyTimestamps'
  | 'string'
  /** A multi-query panel's expression that does not expand (#204, T07 §4.14 v1). */
  | 'expression'
  /** A multi-query LogQL Auto panel with a log-lines answer: lines are not overlaid (#204). */
  | 'logLines'
  /** A histogram over a scalar answer (it bins series values only, T21-012), or a merge of single values. */
  | 'notSeries';

/** The head: indices 0–8 (through `scrapeMs`). */
export const PANEL_KEY_HEAD = 9;
/** `useTimeContext`'s tick reads the length and the window by index: change both. */
const RUN_KEY_LENGTH = 13;

/**
 * `['data', 'panel', tenant, id, text, vars, rank, kind, scrapeMs, step, fromMs, toMs, baselineMs]`: `rank`
 * is the stable top-k statistic the run sends (null: per step, #543; `rankKey`, `last:finite` on
 * finite samples, #549), in the head, so a ranked set
 * is never the placeholder of a per-step one; `scrapeMs` is the query's data interval (ADR-0092; null:
 * 15 s), in the head too, since its rate windows are other values; `baselineMs` is the bar chart's baseline offset
 * (null: no baseline run, #173 Part 3b §4.2), outside the head, so a ghost toggle keeps the
 * previous outcome as the placeholder.
 */
export function panelRunKey(
  tenant: string,
  id: string,
  r: Resolved,
  rank: string | null,
  kind: PanelRunKind,
  stepMs: number,
  w: { readonly fromMs: number; readonly toMs: number },
  baselineMs: number | null,
): readonly unknown[] {
  return [
    'data',
    'panel',
    tenant,
    id,
    r.text,
    r.vars,
    rank,
    kind,
    r.scrapeMs ?? null,
    stepMs,
    w.fromMs,
    w.toMs,
    baselineMs,
  ];
}

/** The key while nothing can be sent (no request): `['data', 'panel', tenant, id, text, null]`. */
export function panelIdleKey(tenant: string, id: string, text: string): readonly unknown[] {
  return ['data', 'panel', tenant, id, text, null];
}

/** Equal heads (`===` per element) and both are run keys (length 13). */
export function sameExceptWindow(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== RUN_KEY_LENGTH || b.length !== RUN_KEY_LENGTH) return false;
  for (let i = 0; i < PANEL_KEY_HEAD; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** What a panel asks, but for the moment (`data/answered.ts`): the key's head and the range as written. */
export function panelQuestion(key: readonly unknown[], range: string): string {
  return JSON.stringify([key.slice(0, PANEL_KEY_HEAD), range]);
}

/** Equal length and `===` per element. */
export function sameKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * ` (line {line}, column {column})` of the first diagnostic when it has a position: 1-based, lines
 * split on `\n`, the column in code points of `text`, at `from`; otherwise ''.
 */
export function positionText(text: string, diagnostics: readonly Diagnostic[]): string {
  const d = diagnostics[0];
  if (d === undefined || !d.positionKnown) return '';
  const before = text.slice(0, d.from);
  const start = before.lastIndexOf('\n') + 1;
  let line = 1;
  for (const c of before) if (c === '\n') line += 1;
  const column = Array.from(before.slice(start)).length + 1;
  return t('panel.errorAt', { line, column });
}

/**
 * `framePlan` per result, vis, units and isolated series (a heatmap's buckets are not cheap): a
 * panel's remounts (the Edit grid, full screen) and the preview reuse the plan of the same result,
 * and a unit edit plans afresh (T22-015). The title is the spec's only per-call part.
 */
const plans = new WeakMap<ExploreResult, Map<string, FramePlan>>();

function cachedPlan(
  vis: VisKind,
  r: ExploreResult,
  units: PanelUnits,
  title: string,
  isolatedKey: string | null = null,
  perStep = false,
  emptyAxes = false,
): FramePlan {
  let byVis = plans.get(r);
  if (byVis === undefined) {
    byVis = new Map();
    plans.set(r, byVis);
  }
  const k = `${vis}|${JSON.stringify(units)}|${isolatedKey ?? ''}|${String(perStep)}|${String(emptyAxes)}`;
  let plan = byVis.get(k);
  if (plan === undefined) {
    plan = framePlan(vis, r, {
      isolatedKey,
      title: '',
      units,
      perStep,
      emptyAxes,
    });
    byVis.set(k, plan);
  }
  return plan.spec === null ? plan : { ...plan, spec: { ...plan.spec, title } };
}

/** The panel's threshold lines on a line or bars spec (ADR-0022); other specs as they are. */
function withThresholds(spec: VisSpec, t: Thresholds | null): VisSpec {
  if (t === null || (spec.kind !== 'line' && spec.kind !== 'bars')) return spec;
  return { ...spec, thresholds: thresholdLines(t, spec.unit) };
}

/**
 * A line panel's style on its spec (T27 §5, #405, #406): its fill, stack and draw options resolved
 * (`resolveStyle`), and a `below` thresholds direction for the `scheme` fill; a panel with no style
 * option draws the ADR-0036 picture with the board's default points, `auto` (T27 §6).
 */
/** A log axis when a line's positive drawn values span more than this many decades (VIZ-014). */
export const AUTO_LOG_DECADES = 3;

/**
 * A line panel's value axes on its spec (T27-006, #408): its stored axes (`vis.axes`, board spec
 * v24); with no left axis stored, a log 10 left axis when every finite value of `data` on its scale is
 * > 0 and they span more than 3 decades (VIZ-014's auto-configuration); those of the series `right`
 * names are on the other axis's (#883).
 */
export function withAxes(
  spec: VisSpec,
  panelVis: DataPanelSpec['vis'],
  data: FrameData | null,
  right: (key: string) => boolean = () => false,
): VisSpec {
  if (spec.kind !== 'line') return spec;
  const axes = axisSpecs(panelVis.axes);
  if (panelVis.axes?.left === undefined && data?.kind === 'series' && spansDecades(data, right)) {
    axes.unshift({
      side: 'left',
      scale: { kind: 'log', base: 10 },
      softMin: null,
      softMax: null,
      min: null,
      max: null,
      label: '',
      decimals: null,
    });
  }
  return axes.length === 0 ? spec : { ...spec, axes };
}

/** Whether every finite value not on the `right` is > 0 and the largest is more than 10^3 × the smallest. */
function spansDecades(
  data: Extract<FrameData, { kind: 'series' }>,
  right: (key: string) => boolean,
): boolean {
  let min = Infinity;
  let max = -Infinity;
  for (const s of data.series) {
    if (right(s.key)) continue;
    for (const v of s.values) {
      if (!Number.isFinite(v)) continue;
      if (!(v > 0)) return false;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return min !== Infinity && max > min * 10 ** AUTO_LOG_DECADES;
}

/** A line's missing-data default from its answer (`vis/style.ts`). */
export { implicitNulls };

export function withStyle(
  spec: VisSpec,
  panelVis: DataPanelSpec['vis'],
  r?: ExploreResult,
): VisSpec {
  if (spec.kind !== 'line') return spec;
  // A LogQL count of log lines: a step with no sample is 0 unless the panel sets `nulls` (T27-002).
  const style = resolveStyle(panelVis.options, implicitNulls(r) === 'zero' ? ZERO_NULLS : null);
  const steps = stepsInForce(panelVis);
  const below = steps?.direction === 'below';
  // T30-001: the colour source of each view (forced colours are the frame's, `ChartFrame`).
  const colourBy = resolveColourBy(panelVis.options, steps, spec.axes ?? [], false);
  // T27-016 (#583): the stored tooltip over its default; absent when nothing is stored.
  const tooltip = resolveTooltip(panelVis.options);
  return {
    ...spec,
    style,
    ...(below ? { thresholdDirection: 'below' as const } : {}),
    colourBy,
    ...(tooltip === null ? {} : { tooltip }),
  };
}

/**
 * The style members of `from` (a line's `style`, `thresholdDirection`, `colourBy`, `tooltip`) on
 * `spec`, with its axes, series sides and field formats (#421), so an isolated series keeps its
 * format, its axis's unit and limits, its side, its look and its tooltip. `key` is that series, `all`
 * those of the panel. Alone on its axis, a right series would take the panel's style: it gets the plain
 * line it was drawn as (#565), as the panel's style where no series has its own, so such a panel
 * still counts as one without styles per series.
 */
function sameStyle(spec: VisSpec, from: VisSpec, key: string, all: readonly string[]): VisSpec {
  if (spec.kind === 'bars' && from.kind === 'bars' && from.colours !== undefined)
    return { ...spec, colours: from.colours };
  if (spec.kind !== 'line' || from.kind !== 'line' || from.style === undefined) return spec;
  const entry = from.seriesStyle?.[key];
  const split = all.some((k) => seriesSide(from, k) === 'left');
  const plain =
    entry !== undefined && entry.own === undefined && split && seriesSide(from, key) === 'right';
  const owned = hasOwnStyles(from);
  const styles =
    plain && owned
      ? { ...from.seriesStyle, [key]: { ...entry, own: plainOf(from.style) } }
      : sideAlone(from.seriesStyle, key);
  const dir = from.thresholdDirection;
  const by = from.colourBy;
  return {
    ...spec,
    style: plain && !owned ? plainOf(from.style) : from.style,
    ...(dir === undefined ? {} : { thresholdDirection: dir }),
    ...(by === undefined ? {} : { colourBy: by }),
    ...(from.tooltip === undefined ? {} : { tooltip: from.tooltip }),
    ...(from.fieldFormat === undefined ? {} : { fieldFormat: from.fieldFormat }),
    ...(from.axes === undefined ? {} : { axes: from.axes }),
    ...(styles === undefined ? {} : { seriesStyle: styles }),
  };
}

/** A stat's graph mode `none` on its spec (T22 §5.1); `sparkline` or absent leaves it absent. */
function withGraphMode(spec: VisSpec, panelVis: DataPanelSpec['vis']): VisSpec {
  // An instant stat (#292) has one value per series: no sparkline either.
  const none = panelVis.options?.graphMode === 'none' || panelVis.options?.queryType === 'instant';
  if (spec.kind !== 'stat' || !none) return spec;
  return { ...spec, graphMode: 'none' };
}

/** A state timeline's spec with the panel's options (T21 §5): mappings, values, row height, pages. */
function withStateOptions(spec: VisSpec, panelVis: DataPanelSpec['vis']): VisSpec {
  if (spec.kind !== 'stateTimeline' || panelVis.kind !== 'stateTimeline') return spec;
  return { ...spec, ...stateOptions(panelVis.options) };
}

type FrameView = Extract<PanelView, { kind: 'frame' }>;

/** A volume frame's data with one level isolated, per data and key. */
const isolatedVolume = new WeakMap<FrameData, Map<string, FrameData>>();

/**
 * The frame with `key` isolated (framePlan's isolation, cached per result, vis, units and key);
 * `view` itself when key is null; its units are the view's, so bounds and counts survive it. Thresholds are carried over. A volume frame keeps its spec (the
 * level stack) and draws only the series of `key`.
 */
export function panelFrame(
  v: FrameView,
  key: string | null,
): { readonly spec: VisSpec; readonly data: FrameData } {
  if (key === null) return v;
  if (v.volume === true && v.data.kind === 'series') {
    let byKey = isolatedVolume.get(v.data);
    if (byKey === undefined) {
      byKey = new Map();
      isolatedVolume.set(v.data, byKey);
    }
    let data = byKey.get(key);
    if (data === undefined) {
      data = { kind: 'series', series: v.data.series.filter((x) => x.key === key) };
      byKey.set(key, data);
    }
    return { spec: v.spec, data };
  }
  const plan = cachedPlan(v.vis, v.held ?? v.result, v.units, v.spec.title, key, v.perStep);
  if (plan.spec === null || plan.data === null) return v;
  const spec = sameStyle(
    withThresholds(plan.spec, v.thresholds),
    v.spec,
    key,
    v.data.kind === 'series' ? v.data.series.map((s) => s.key) : [],
  );
  return { spec, data: withFit(plan.data, v.fit) };
}

/** `data` with the line's fit and transition (#304 §A.3, ADR-0039), per data object. */
const fitted = new WeakMap<FrameData, Map<string, FrameData>>();

function withFit(
  data: FrameData,
  fit: TimeWindow | undefined,
  transition?: 'crossfade',
): FrameData {
  if (data.kind !== 'series' || (fit === undefined && transition === undefined)) return data;
  const k = `${String(fit?.fromMs)}|${String(fit?.toMs)}|${transition ?? ''}`;
  let byKey = fitted.get(data);
  if (byKey === undefined) {
    byKey = new Map();
    fitted.set(data, byKey);
  }
  let d = byKey.get(k);
  if (d === undefined) {
    d = {
      ...data,
      ...(fit === undefined ? {} : { fit }),
      ...(transition === undefined ? {} : { transition }),
    };
    byKey.set(k, d);
  }
  return d;
}

const rowsOf = new WeakMap<ExploreResult, Map<string | null, readonly SeriesRow[]>>();

/**
 * seriesRows(result, legendFormat), cached per result (WeakMap) and template (#204), each in the colour that `spec`
 * draws it in (T28-004, ADR-0095).
 */
export function legendRows(
  r: ExploreResult,
  legendFormat: string | null = null,
  spec?: VisSpec,
): readonly SeriesRow[] {
  const rows = plainRows(r, legendFormat);
  const given =
    spec?.kind === 'line' ? spec.seriesStyle : spec?.kind === 'bars' ? spec.colours : undefined;
  if (spec === undefined || given === undefined || r.kind !== 'series') return rows;
  let bySpec = colouredRows.get(rows);
  if (bySpec === undefined) {
    bySpec = new WeakMap();
    colouredRows.set(rows, bySpec);
  }
  let out = bySpec.get(given);
  if (out === undefined) {
    const byKey = new Map(r.series.map((s) => [s.key, seriesColourOf(spec, s)]));
    out = rows.map((x) => ({ ...x, colourIndex: byKey.get(x.key) ?? x.colourIndex }));
    bySpec.set(given, out);
  }
  return out;
}

/** By the plain rows, then by the styles or colours of the spec. */
const colouredRows = new WeakMap<readonly SeriesRow[], WeakMap<object, readonly SeriesRow[]>>();

function plainRows(r: ExploreResult, legendFormat: string | null): readonly SeriesRow[] {
  let byFormat = rowsOf.get(r);
  if (byFormat === undefined) {
    byFormat = new Map();
    rowsOf.set(r, byFormat);
  }
  let rows = byFormat.get(legendFormat);
  if (rows === undefined) {
    rows = seriesRows(r, legendFormat);
    byFormat.set(legendFormat, rows);
  }
  return rows;
}

/** The text of a refused expression (#204). */
export function expressionText(run: Pick<PanelRun, 'expression'>): string {
  const e = run.expression;
  if (e === undefined) return t('panel.expression.none', { ref: '' });
  switch (e.reason) {
    case 'unknown':
      return t('panel.expression.unknown', { ref: e.ref, named: e.named ?? '' });
    case 'expression':
      return t('panel.expression.chained', { ref: e.ref, named: e.named ?? '' });
    case 'none':
      return t('panel.expression.none', { ref: e.ref });
  }
}

const message = (state: PanelState, text: string): Extract<PanelView, { kind: 'message' }> => ({
  kind: 'message',
  state,
  text,
});

/**
 * A series result drawn as a line or bars with a panel's vis (its unit, style, axes, fields and
 * display thresholds), as the panel would draw it: the backtest chart (#673 §4.2a). It has its axes
 * without a series too: the rule's lines and lanes stand on them.
 */
export function seriesFrameView(
  kind: 'line' | 'bars',
  r: ExploreResult,
  panelVis: DataPanelSpec['vis'],
  title: string,
): PanelView {
  return frameView(kind, r, false, panelVis, title, undefined, undefined, false, true);
}

const stringView = (value: string): PanelView =>
  message('string', t('explore.result.string', { value }));

/** Several queries that all answer single values, which the overlay leaves out: not "No data". */
const singleValues = (): PanelView => message('notSeries', tp('panel.singleValues'));

/** "No data" (#888, VIZ-151), or the panel's own text for no value when there is no series at all. */
function noDataView(why: NoDataReason, panelVis: DataPanelSpec['vis']): PanelView {
  const own = panelVis.fields?.defaults?.noValue?.trim() ?? '';
  if (why === 'series' && own !== '') {
    return { ...message('noData', own), ...(panelVis.kind === 'stat' ? { large: true } : {}) };
  }
  return { ...message('noData', tp('panel.noData')), detail: noDataDetail(why) };
}

/** What `r` drawn as `vis` shows when it has nothing to draw: "No data" once answered; else null. */
function emptyView(
  vis: DataPanelSpec['vis']['kind'],
  r: ExploreResult,
  answered: boolean,
  panelVis: DataPanelSpec['vis'],
): PanelView | null {
  const why = noDataOf(vis, r);
  if (why === null) return null;
  return answered ? noDataView(why, panelVis) : { kind: 'loading' };
}

/**
 * The frame of `r` drawn as `chosen`, or the notice it has (PromQL's rows, §4.2), in the panel's
 * units resolved on `chosen` (T22-015).
 */
function frameView(
  chosen: VisKind,
  input: ExploreResult,
  rateApplied: boolean,
  panelVis: DataPanelSpec['vis'],
  title: string,
  baseline?: Baseline,
  sources: FieldSources = defaultSources(rateApplied),
  perStep = false,
  emptyAxes = false,
  /** What is in the time shown of `input`, a held span: the colours are settled by it alone. */
  visible: ExploreResult = input,
): PanelView {
  const units = panelUnits(panelVis, chosen, rateApplied);
  // A line's display names (#421, T28-006): the frame is planned from the renamed input.
  const r = chosen === 'line' ? renamedInput(panelVis, input, sources).input : input;
  // A gauge or a bullet is its plan over the stat's tiles (ADR-0057, #431); none draws empty.
  if ((chosen === 'gauge' || chosen === 'bullet') && r.kind !== 'string') {
    return gaugeView(chosen, r, units, panelVis, title, baseline, sources);
  }
  // A stat of series or a scalar is its tiles (ADR-0051, #174).
  if (chosen === 'stat' && (r.kind === 'scalar' || (r.kind === 'series' && r.series.length > 0))) {
    return statView(r, units, panelVis, title, baseline, sources);
  }
  const covers = chosen === 'stateTimeline' && (perStep || rateApplied);
  const plan = cachedPlan(chosen, r, units, title, null, covers, emptyAxes);
  if (plan.notice === 'noData') return noDataView('series', panelVis);
  if (plan.notice === 'noBuckets') return message('noBuckets', t('explore.vis.noBuckets'));
  if (plan.notice === 'tooManyTimestamps') {
    return message('tooManyTimestamps', t('explore.vis.tooManyTimestamps'));
  }
  if (plan.notice === 'string') return message('string', t('explore.result.string', { value: '' }));
  // `chosen` is never a geomap here: a geomap panel is routed to its host above.
  if (plan.notice === 'geomap') return message('kindUnavailable', t('panel.kindUnavailable'));
  const thresholds = stepsInForce(panelVis);
  const v = withFields(
    {
      kind: 'frame',
      spec: withAxes(
        withStyle(
          withStateOptions(
            withGraphMode(withThresholds(plan.spec, thresholds), panelVis),
            panelVis,
          ),
          panelVis,
          r,
        ),
        panelVis,
        plan.data,
        chosen === 'line' ? onRight(panelVis, input, sources) : undefined,
      ),
      data: plan.data,
      vis: chosen,
      result: r,
      units,
      thresholds,
      legend: panelLegend(panelVis),
      legendFormat: panelVis.legendFormat ?? null,
      ...(covers ? { perStep: true } : {}),
    },
    panelVis,
    sources,
  );
  if (visible.kind !== 'series' || input.kind !== 'series') return v;
  return { ...v, spec: withSeriesColours(v.spec, visible.series, input.series) };
}

/** The field settings of a plan (#421, #565), and their part of its cache key; none without any. */
function planFields(
  panelVis: DataPanelSpec['vis'],
  sources: FieldSources,
): { readonly fields: PlanFields | undefined; readonly key: unknown } {
  if (!fieldsActive(panelVis.fields)) return { fields: undefined, key: null };
  return {
    fields: { vis: panelVis, sources },
    // The thresholds as they are stored: a field's percents are of its own limits.
    key: [
      panelVis.fields,
      panelVis.unit ?? null,
      panelVis.thresholds ?? null,
      sources.all,
      [...(sources.byKey ?? [])],
    ],
  };
}

/** The stat plans of one result: by baseline object, then for none, one still out and a failed one. */
interface StatPlansOf {
  readonly byBase: WeakMap<ExploreResult, Map<string, StatPlan>>;
  readonly none: Map<string, StatPlan>;
  readonly pending: Map<string, StatPlan>;
  readonly failed: Map<string, StatPlan>;
}

const statPlans = new WeakMap<ExploreResult, StatPlansOf>();

/**
 * A stat panel's frame view (T22 §4.1, ADR-0051): `statPlan` of `r` with the panel's options,
 * thresholds, legend name and, when the baseline run answered, its values by key; cached on every
 * input (`r` and `baseline` by identity, the rest by JSON), so a remount reuses it. The title is
 * set per call.
 */
function statView(
  r: NonString,
  units: PanelUnits,
  panelVis: DataPanelSpec['vis'],
  title: string,
  b: Baseline | undefined,
  sources: FieldSources,
): PanelView {
  let of = statPlans.get(r);
  if (of === undefined) {
    of = { byBase: new WeakMap(), none: new Map(), pending: new Map(), failed: new Map() };
    statPlans.set(r, of);
  }
  let byInput: Map<string, StatPlan> | undefined;
  if (b === undefined) byInput = of.none;
  else if (typeof b === 'string') byInput = of[b];
  else {
    byInput = of.byBase.get(b);
    if (byInput === undefined) {
      byInput = new Map();
      of.byBase.set(b, byInput);
    }
  }
  const thresholds = stepsInForce(panelVis);
  const unjudged = thresholds === null && hasThresholds(panelVis);
  const legendFormat = panelVis.legendFormat ?? null;
  // A stat's fields (#421): resolved in the plan, keyed by the configuration and the sources.
  const { fields, key } = planFields(panelVis, sources);
  const k = JSON.stringify([
    units.value,
    panelVis.options ?? null,
    thresholds,
    unjudged,
    legendFormat,
    key,
  ]);
  let plan = byInput.get(k);
  if (plan === undefined) {
    plan = statPlan(r, {
      title: '',
      unit: units.value,
      options: panelVis.options,
      thresholds,
      unjudged,
      legendFormat,
      base: baselineResult(b),
      ...comparisonOf(b),
      ...(fields === undefined ? {} : { fields }),
    });
    byInput.set(k, plan);
  }
  return {
    kind: 'frame',
    spec: { ...plan.spec, title },
    data: tilesApart(plan, title),
    vis: 'stat',
    result: r,
    units,
    thresholds: plan.thresholds,
    legend: panelLegend(panelVis),
    legendFormat,
    stat: {
      all: plan.all,
      layout: plan.layout,
      coverage: plan.coverage,
      rows: plan.rows,
      facts: { ...plan.facts, subject: title },
      baselineFailed: b === 'failed',
    },
  };
}

/** By the stat's plan data and the title that colours its tiles, so that a render has the same data as the one before. */
const apart = new WeakMap<object, Map<string, StatPlan['data']>>();

/** The data of a stat with its tiles told apart (ADR-0095), over every tile before the cap. */
function tilesApart(plan: Pick<StatPlan, 'data' | 'all'>, title: string): StatPlan['data'] {
  let byTitle = apart.get(plan.all);
  if (byTitle === undefined) {
    byTitle = new Map();
    apart.set(plan.all, byTitle);
  }
  let data = byTitle.get(title);
  if (data === undefined) {
    const { tiles } = plan.data;
    const next = withDistinctTiles(tiles, plan.all, title);
    data = next === tiles ? plan.data : { ...plan.data, tiles: next };
    byTitle.set(title, data);
  }
  return data;
}

/** The gauge and bullet plans of one result, by kind, baseline and inputs (as `statPlans`). */
const gaugePlans = new WeakMap<ExploreResult, Map<string, GaugePlan | BulletPlan>>();
const gaugeBases = new WeakMap<
  ExploreResult,
  WeakMap<ExploreResult, Map<string, GaugePlan | BulletPlan>>
>();

/**
 * A gauge or bullet panel's frame view (T22 §4.8, ADR-0057): `gaugePlan` or `bulletPlan` of `r`
 * with the panel's options, thresholds, legend name and the baseline run's values; cached on every
 * input as `statView`. The title is set per call; `stat` carries the tiles, coverage, rows
 * and facts as a stat's does.
 */
function gaugeView(
  kind: 'gauge' | 'bullet',
  r: NonString,
  units: PanelUnits,
  panelVis: DataPanelSpec['vis'],
  title: string,
  b: Baseline | undefined,
  sources: FieldSources,
): PanelView {
  const base = baselineResult(b);
  let byInput: Map<string, GaugePlan | BulletPlan> | undefined;
  if (base === null) {
    byInput = gaugePlans.get(r);
    if (byInput === undefined) {
      byInput = new Map();
      gaugePlans.set(r, byInput);
    }
  } else {
    let of = gaugeBases.get(r);
    if (of === undefined) {
      of = new WeakMap();
      gaugeBases.set(r, of);
    }
    byInput = of.get(base);
    if (byInput === undefined) {
      byInput = new Map();
      of.set(base, byInput);
    }
  }
  const thresholds = stepsInForce(panelVis);
  const unjudged = thresholds === null && hasThresholds(panelVis);
  const legendFormat = panelVis.legendFormat ?? null;
  const { fields, key } = planFields(panelVis, sources);
  const k = JSON.stringify([
    kind,
    typeof b === 'string' ? b : null,
    units.value,
    panelVis.options ?? null,
    thresholds,
    unjudged,
    legendFormat,
    key,
  ]);
  let plan = byInput.get(k);
  if (plan === undefined) {
    const input = {
      title: '',
      unit: units.value,
      options: panelVis.options,
      thresholds,
      unjudged,
      legendFormat,
      base,
      ...comparisonOf(b),
      fields,
    };
    plan = kind === 'gauge' ? gaugePlan(r, input) : bulletPlan(r, input);
    byInput.set(k, plan);
  }
  return {
    kind: 'frame',
    spec: { ...plan.spec, title },
    data: plan.data,
    vis: kind,
    result: r,
    units,
    thresholds: plan.thresholds,
    legend: panelLegend(panelVis),
    legendFormat,
    stat: {
      all: plan.all,
      layout: plan.layout,
      coverage: plan.coverage,
      rows: plan.rows,
      facts: { ...plan.facts, subject: title },
      baselineFailed: b === 'failed',
    },
  };
}

/** `fromRange(series)` of a stream panel's metric answer, per answer (WeakMap). */
const streamResults = new WeakMap<StreamSeries, ExploreResult>();

function streamResult(s: StreamSeries): ExploreResult {
  let r = streamResults.get(s);
  if (r === undefined) {
    r = fromRange(s);
    streamResults.set(s, r);
  }
  return r;
}

/** A log volume frame's units: none (the levels are line counts; `vis.unit` is ignored). */
const VOLUME_UNITS = panelUnits(undefined, 'bars', false);

/** The volume frame of a Bars panel on a log query (plan #67 §3.4), per volume answer. */
const volumePlans = new WeakMap<VolumeResult, ReturnType<typeof volumePlan>>();

/** A LogQL panel's stream path (§3.4): its pager's state decides. */
function streamView(s: PanelStream, panelVis: DataPanelSpec['vis'], title: string): PanelView {
  const state = s.state;
  if (s.pager === null || state === null) return { kind: 'loading' };
  if (state.phase === 'streams') return { kind: 'stream', stream: { ...s, pager: s.pager } };
  if (state.phase === 'series' && state.series !== null) {
    if (panelVis.kind === 'logs') return message('logs', t('panel.noVis'));
    const r = streamResult(state.series);
    // Any kind but these is a line (below).
    const vis = panelVis.kind;
    const own = vis === 'pie' || vis === 'barchart' || vis === 'bargauge';
    const nothing = emptyView(own ? vis : 'line', r, true, panelVis);
    if (nothing !== null) return nothing;
    if (panelVis.kind === 'pie' && r.kind !== 'string') {
      return pieView(r, { title, rateApplied: false, panelVis, lang: 'logql' });
    }
    if (panelVis.kind === 'barchart' && r.kind !== 'string') {
      return categoryView(r, {
        title,
        rateApplied: false,
        panelVis,
        lang: 'logql',
        baseline: undefined,
      });
    }
    if (panelVis.kind === 'bargauge' && r.kind !== 'string') {
      return bargaugeView(r, { title, rateApplied: false, panelVis, lang: 'logql' });
    }
    return frameView('line', r, false, panelVis, title);
  }
  return { kind: 'loading' };
}

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

/** The models of one result: by baseline object, then for no baseline and a failed one. */
interface ModelsOf {
  readonly byBase: WeakMap<ExploreResult, Map<string, BarchartModel>>;
  readonly none: Map<string, BarchartModel>;
  readonly failed: Map<string, BarchartModel>;
}

const models = new WeakMap<ExploreResult, ModelsOf>();

/**
 * A saved bar chart's view (plan #173 Part 3b §4.1): `barchartModel` of `r` with the panel's
 * options and thresholds and, when the baseline run answered, its rows' baselines. The model is
 * cached on every input: `r` and `baseline` by object identity, then the title, the resolved unit
 * (the panel's, rated after the rewrite, T22-015), the options and the thresholds by their JSON, so
 * a remount (the Edit grid, full screen, the preview) reuses it and any edit builds a new one.
 */
export function categoryView(
  r: NonString,
  o: {
    readonly title: string;
    readonly rateApplied: boolean;
    readonly panelVis: DataPanelSpec['vis'];
    readonly lang: 'promql' | 'logql';
    /** Where each field came from; absent: ref A, rated as `rateApplied`. */
    readonly sources?: FieldSources | undefined;
    readonly baseline: Baseline | undefined;
  },
): PanelView {
  let of = models.get(r);
  if (of === undefined) {
    of = { byBase: new WeakMap(), none: new Map(), failed: new Map() };
    models.set(r, of);
  }
  const b = o.baseline;
  let byInput: Map<string, BarchartModel> | undefined;
  if (b === undefined || b === 'pending') byInput = of.none;
  else if (b === 'failed') byInput = of.failed;
  else {
    byInput = of.byBase.get(b);
    if (byInput === undefined) {
      byInput = new Map();
      of.byBase.set(b, byInput);
    }
  }
  const thresholds = stepsInForce(o.panelVis);
  const unit = panelUnits(o.panelVis, 'barchart', o.rateApplied).value;
  const legendFormat = o.panelVis.legendFormat ?? null;
  const { fields, key } = planFields(o.panelVis, o.sources ?? defaultSources(o.rateApplied));
  const k = JSON.stringify([
    o.title,
    unit,
    o.panelVis.options ?? null,
    thresholds,
    legendFormat,
    key,
  ]);
  let model = byInput.get(k);
  if (model === undefined) {
    model = barchartModel(r, {
      title: o.title,
      unit,
      options: o.panelVis.options,
      thresholds,
      legendFormat,
      base: baselineResult(b),
      fields,
    });
    byInput.set(k, model);
  }
  return { kind: 'category', model, baselineFailed: b === 'failed', lang: o.lang };
}

const piePlans = new WeakMap<ExploreResult, Map<string, PiePlan>>();

/**
 * A saved pie's view (T22 §4.1, #175): `piePlan` of `r` with the panel's options, thresholds and
 * legend name, cached per result and by the JSON of the rest; the guard's fallback is a bar chart's
 * `category` view with the notice. A pie runs no baseline (T22 §4.3: n/a).
 */
export function pieView(
  r: NonString,
  o: {
    readonly title: string;
    readonly rateApplied: boolean;
    readonly panelVis: DataPanelSpec['vis'];
    readonly lang: 'promql' | 'logql';
    /** Where each field came from; absent: ref A, rated as `rateApplied`. */
    readonly sources?: FieldSources | undefined;
  },
): PanelView {
  let byInput = piePlans.get(r);
  if (byInput === undefined) {
    byInput = new Map();
    piePlans.set(r, byInput);
  }
  const thresholds = stepsInForce(o.panelVis);
  const unit = panelUnits(o.panelVis, 'pie', o.rateApplied).value;
  const legendFormat = o.panelVis.legendFormat ?? null;
  const { fields, key } = planFields(o.panelVis, o.sources ?? defaultSources(o.rateApplied));
  const k = JSON.stringify([
    o.title,
    unit,
    o.panelVis.options ?? null,
    thresholds,
    legendFormat,
    key,
  ]);
  let plan = byInput.get(k);
  if (plan === undefined) {
    plan = piePlan(r, {
      title: o.title,
      unit,
      options: o.panelVis.options,
      thresholds,
      legendFormat,
      fields,
    });
    byInput.set(k, plan);
  }
  return plan.kind === 'pie'
    ? { kind: 'pie', model: plan.model, lang: o.lang }
    : {
        kind: 'category',
        model: plan.model,
        baselineFailed: false,
        lang: o.lang,
        notice: plan.notice,
      };
}

const gaugeModels = new WeakMap<ExploreResult, Map<string, BargaugeModel>>();

/**
 * A saved bar gauge's view (#415, ADR-0047): `bargaugeModel` of `r` with the panel's options,
 * thresholds and resolved unit, cached as `categoryView` caches (by `r`, then the inputs' JSON).
 */
export function bargaugeView(
  r: NonString,
  o: {
    readonly title: string;
    readonly rateApplied: boolean;
    readonly panelVis: DataPanelSpec['vis'];
    readonly lang: 'promql' | 'logql';
    /** Where each field came from; absent: ref A, rated as `rateApplied`. */
    readonly sources?: FieldSources | undefined;
  },
): PanelView {
  let byInput = gaugeModels.get(r);
  if (byInput === undefined) {
    byInput = new Map();
    gaugeModels.set(r, byInput);
  }
  const thresholds = stepsInForce(o.panelVis);
  const unjudged = thresholds === null && hasThresholds(o.panelVis);
  const unit = panelUnits(o.panelVis, 'bargauge', o.rateApplied).value;
  const legendFormat = o.panelVis.legendFormat ?? null;
  const { fields, key } = planFields(o.panelVis, o.sources ?? defaultSources(o.rateApplied));
  const k = JSON.stringify([
    o.title,
    unit,
    o.panelVis.options ?? null,
    thresholds,
    unjudged,
    legendFormat,
    key,
  ]);
  let model = byInput.get(k);
  if (model === undefined) {
    model = bargaugeModel(r, {
      title: o.title,
      unit,
      options: o.panelVis.options,
      thresholds,
      unjudged,
      legendFormat,
      fields,
    });
    byInput.set(k, model);
  }
  return { kind: 'bargauge', model, lang: o.lang };
}

/**
 * A saved histogram's view (#208, T21 §5, T21-012): the result's series with the panel's options
 * and resolved unit (T22-015, rated after the rewrite); a scalar is the `notSeries` notice.
 */
export function histogramView(
  r: NonString,
  o: {
    readonly title: string;
    readonly rateApplied: boolean;
    readonly panelVis: DataPanelSpec['vis'];
    readonly lang: 'promql' | 'logql';
  },
): PanelView {
  if (r.kind !== 'series') return message('notSeries', t('panel.hist.notSeries'));
  const unit = panelUnits(o.panelVis, 'histogram', o.rateApplied).value;
  const h = histogramOptions(o.panelVis.options);
  return {
    kind: 'histogram',
    spec: {
      kind: 'histogram',
      title: o.title,
      unit,
      scale: h.scale,
      groupMode: h.groupMode,
      cumulative: h.cumulative,
    },
    options: { ...h, unit },
    series: r.series,
    source: r.source,
    query: r.completeness,
    lang: o.lang,
  };
}

/**
 * `v` with a stat's own colour of the stored title: another picked value changes the title that is shown, and
 * a panel keeps its colour (#888 A3c).
 */
export function colouredBy(v: PanelView, stored: string): PanelView {
  if (v.kind !== 'frame' || v.spec.kind !== 'stat' || !stored.includes('$')) return v;
  const spec = { ...v.spec, colourOf: stored };
  if (v.stat === undefined || v.data.kind !== 'stats') return { ...v, spec };
  // From the tiles as planned: those of the data are told apart by the title that is shown.
  const planned = new Map(v.stat.all.map((x) => [x.key, x]));
  const tiles = v.data.tiles.map((x) => planned.get(x.key) ?? x);
  return { ...v, spec, data: tilesApart({ data: { ...v.data, tiles }, all: v.stat.all }, stored) };
}

/**
 * Pure: §4.2's table, first match. `panelVis` is the panel's `vis` (its kind, thresholds and
 * legend); `title` is the panel title as shown (`usePanelTitle`). A LogQL panel's rows (plan #67 §3.4) follow
 * the blocked and error rows: its stream path, then its frame path by the probe's answer kind.
 */
export function panelView(
  run: PanelRun,
  panelVis: DataPanelSpec['vis'],
  title: string,
  surface: 'board' | 'preview' = 'board',
): PanelView {
  const v = viewOf(run, panelVis, title, surface);
  if (v.kind !== 'frame') return v;
  const withRun =
    run.runAt === undefined
      ? v
      : {
          ...v,
          compare: run.runAt,
          ...(run.runScope === undefined ? {} : { compareScope: run.runScope }),
        };
  return run.fetching ? { ...withRun, fetching: true } : withRun;
}

function viewOf(
  run: PanelRun,
  panelVis: DataPanelSpec['vis'],
  title: string,
  surface: 'board' | 'preview',
): PanelView {
  const vis = panelVis.kind;
  switch (run.blocked) {
    case 'logs':
      return message('logs', t('panel.noVis'));
    case 'kindUnavailable':
      return message('kindUnavailable', t('panel.kindUnavailable'));
    case 'empty':
      return message('empty', t('panel.empty'));
    case 'variable':
      return message(
        'variable',
        t('panel.variable', { names: run.missing.map((n) => `$${n}`).join(', ') }),
      );
    case 'variableTooMany':
      return message('variableTooMany', t('panel.variableTooMany', { label: run.tooMany ?? '' }));
    case 'variableNewer':
      return message(
        'variableNewer',
        tp('panel.variableNewer', { label: run.newerVariable ?? '' }),
      );
    case 'variablePattern':
      return message(
        'variablePattern',
        tp('panel.variablePattern', { label: run.badPattern ?? '' }),
      );
    case 'variableEmpty':
      // The panel's own text for no value would hide the reason.
      return {
        ...message('noData', tp('panel.noData')),
        detail: tp('variables.empty', { label: run.emptyVariable ?? '' }),
      };
    case 'langFailed':
      return message('langFailed', t('panel.langFailed'));
    case 'refused':
      if (run.refusal === 'tooLong' && run.longVariable != null)
        return message('refused', tp('panel.listTooLong', { label: run.longVariable }));
      return message('refused', refusalText(run.refusal ?? 'queryTooLarge'));
    case 'expression':
      return message('expression', expressionText(run));
    case 'logLines':
      return message('logLines', t('panel.logLines'));
    default:
      break;
  }
  // A geomap's host renders loading and the error itself (T24-088); a LogQL log answer has no
  // values to place.
  if (vis === 'geomap' || vis === 'table') {
    const streams = run.outcome?.logKind === 'streams' || run.stream?.state?.phase === 'streams';
    if (streams) return message('notMetric', t('panel.logs.notMetric'));
    const o = run.error === null ? run.outcome : null;
    if (o?.result.kind === 'string') return stringView(o.result.value);
    const none = o !== null && isAnswered(run) && noDataOf(vis, o.result) !== null;
    // A table joins the queries' own answers; a map places the merge.
    if (none && o.leftOut === true && vis === 'geomap') return singleValues();
    return none && o.leftOut !== true ? { kind: vis, noData: true } : { kind: vis };
  }
  if (run.error !== null) {
    const ev = errorView(run.error, run.diagnostics) ?? { text: t('error.generic'), narrow: false };
    return {
      kind: 'error',
      text: ev.text,
      detail: ev.text + positionText(run.text, run.diagnostics),
      narrow: ev.narrow,
    };
  }
  if (run.stream !== null) return streamView(run.stream, panelVis, title);
  const o = run.outcome;
  if (o === null) return { kind: 'loading' };
  const r = o.result;
  if (o.logKind === 'streams') {
    if (vis !== 'bars' || o.volume === undefined) {
      return message('notMetric', t('panel.logs.notMetric'));
    }
    if (emptyVolume(o.volume)) {
      return isAnswered(run) ? noDataView('series', panelVis) : { kind: 'loading' };
    }
    let plan = volumePlans.get(o.volume);
    if (plan === undefined) {
      plan = volumePlan(o.volume);
      volumePlans.set(o.volume, plan);
    }
    const thresholds = stepsInForce(panelVis);
    return {
      kind: 'frame',
      spec: withThresholds(plan.spec, thresholds),
      data: plan.data,
      vis: 'bars',
      result: r,
      // The log volume ignores `vis.unit` (§4.1): its levels are line counts.
      units: VOLUME_UNITS,
      thresholds,
      legend: panelLegend(panelVis),
      // The levels are the series (`{{level}}` names them, #204).
      legendFormat: panelVis.legendFormat ?? null,
      volume: true,
    };
  }
  if (r.kind === 'string') return stringView(r.value);
  const answered = isAnswered(run);
  if (answered && o.leftOut === true && noDataOf(vis, r) === 'series') return singleValues();
  const nothing = emptyView(vis, r, answered, panelVis);
  if (nothing !== null) return nothing;
  // A saved histogram (#208, T21 §5): its series go to the panel's worker (T21-016).
  if (vis === 'histogram') {
    return histogramView(r, {
      title,
      rateApplied: o.planned.rateApplied,
      panelVis,
      lang: o.logKind !== undefined ? 'logql' : 'promql',
    });
  }
  // A saved pie (#175): its guard may plan it as bars.
  if (vis === 'pie') {
    return pieView(r, {
      title,
      rateApplied: o.planned.rateApplied,
      panelVis,
      lang: o.logKind !== undefined ? 'logql' : 'promql',
      sources: o.sources,
    });
  }
  // A saved bar chart (#173 Part 3b §4.1): PromQL with its baseline, LogQL's series answer without.
  if (vis === 'barchart') {
    const logql = o.logKind !== undefined;
    return categoryView(r, {
      title,
      rateApplied: o.planned.rateApplied,
      panelVis,
      lang: logql ? 'logql' : 'promql',
      baseline: logql ? undefined : o.baseline,
      sources: o.sources,
    });
  }
  // A saved bar gauge (#415): its own model, PromQL and LogQL's series answer alike.
  if (vis === 'bargauge') {
    return bargaugeView(r, {
      title,
      rateApplied: o.planned.rateApplied,
      panelVis,
      lang: o.logKind !== undefined ? 'logql' : 'promql',
      sources: o.sources,
    });
  }
  // A board `auto` panel chooses from the default set (T22 §4.5, owner): never a bar chart; the
  // editor's draft preview passes the set with the bullet (T22-031), so a value against a
  // threshold or target previews as one there while the stored panel stays a stat.
  const steps = (stepsInForce(panelVis)?.steps.length ?? 0) > 0;
  const auto = autoVis({
    histogram: o.planned.histogram,
    rateApplied: o.planned.rateApplied,
    result: r,
    thresholds: steps,
    target: panelVis.options?.target !== undefined,
    ...(surface === 'preview' ? { available: EDITOR_VIS } : {}),
  });
  // PromQL `logs` is blocked above, a geomap routed to its host, a pie and a bar gauge planned
  // above; any other
  // saved kind overrides the auto vis.
  // A LogQL metric answer on Auto is a line, as on the stream path (`streamView`; #204's merge).
  const saved = vis === 'auto' && o.logKind === 'series' ? 'line' : vis === 'logs' ? 'auto' : vis;
  const chosen = chooseVis(saved, auto) ?? 'line';
  // By the visible result, not the held span: the axes are the window's.
  const bare = emptyView(chosen, r, answered, panelVis);
  if (bare !== null) return bare;
  const sources = o.sources ?? defaultSources(o.planned.rateApplied);
  const input = chosen === 'line' && o.held !== undefined ? o.held : r;
  const v = frameView(
    chosen,
    input,
    o.planned.rateApplied,
    panelVis,
    title,
    // A saved stat's, gauge's or bullet's baseline run (T22-012, #174): PromQL only, as the bar
    // chart's.
    (vis === 'stat' || vis === 'gauge' || vis === 'bullet') && o.logKind === undefined
      ? o.baseline
      : undefined,
    sources,
    run.perStep,
    false,
    r,
  );
  if (v.kind !== 'frame' || chosen !== 'line' || o.held === undefined) return v;
  // A store-backed line (#304 §4.1): drawn from the held span with the visible fit; the legend
  // and isolation read the visible result. Both take the held span's display names (#421).
  const { rename } = renamedInput(panelVis, input, sources);
  return {
    ...v,
    data: withFit(v.data, o.fit, o.transition),
    result: rename(r),
    held: rename(o.held),
    ...(o.fit === undefined ? {} : { fit: o.fit }),
    ...(run.stale.length === 0 ? {} : { stale: run.stale }),
  };
}
