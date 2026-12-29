/**
 * The bar chart's plan (ADR-0028, plan #173 Part 2 §3.4): `barchartModel` computes every row once
 * per result and options, without a size; `fitBarchart` caps them for the measured cell at the
 * category extent every engine lays out (`categoryExtent`), and degrades names, then value labels,
 * then the frame (`tooSmall`) while the value axis is too short.
 *
 * With `groupBy` (T22 §4.9, plan #434) the model also holds the groups, the group cap and the
 * categories (`barGroups.ts`), and the fit plans the grouped bars or the piles per cell size
 * (`GroupedFit`). Until E2 (#435) draws them, such a fit is the `groupedPending` notice: nothing
 * counts as drawn, and `planned` holds what E2 will draw.
 */
import type { VisOptions } from '../api/types';
import { barchartOptions } from '../boards/options';
import type { Completeness } from '../data/decode';
import type { CapCounts, CategoryRow, Coverage, FrameData, Reducer, State } from '../data/frames';
import type { BarchartSpec, SummaryFacts, ThresholdState, Unit, ValueRange } from '../engine/api';
import { barLayout, minPlotPx } from '../engine/canvas2d/barLayout';
import { categoryExtent } from '../engine/canvas2d/layout';
import { t } from '../i18n/t';
import { withDistinct } from './distinctColours';
import type { ExploreResult } from './autovis';
import {
  barCap,
  capMarks,
  categoryCoverage,
  categoryRows,
  outsideCount,
  panelRows,
  resolveBounds,
  summaryFacts,
  tooSmallText,
  type Capped,
  type PanelRows,
} from './reduce';
import { SEVERITY, thresholdLines, type Thresholds } from './thresholds';
import { mappedMarks, markFields, type PlanFields } from './tileFields';
import {
  capGroups,
  categoryPlans,
  compareScaled,
  GROUP_BAND_PX,
  groupMarks,
  groupOrder,
  inUnits,
  scaledSum,
  scaledValue,
  stackPile,
  type CategoryPlan,
  type Group,
  type GroupCap,
  type GroupedMark,
  type GroupMode,
  type Pile,
  type PileOptions,
  type Scaled,
} from './barGroups';

/** A grouped or stacked bar chart's model (T22 §4.9, #434): once per result and options. */
export interface GroupedModel {
  readonly by: string;
  readonly mode: GroupMode;
  readonly marks: readonly GroupedMark[];
  /** In group order. */
  readonly groups: readonly Group[];
  readonly cap: GroupCap;
  /** Sorted. */
  readonly categories: readonly CategoryPlan[];
}

/** A grouped or stacked bar chart's fit in a cell (T22 §4.9, #434): what E2 draws. */
export interface GroupedFit {
  /** `stacked` when percent fell back. */
  readonly mode: GroupMode;
  readonly percentFallback: boolean;
  /** The category band, CSS px. */
  readonly band: number;
  /** In units of `valueScale`: within [−1, 1]. */
  readonly domain: ValueRange;
  readonly valueScale: Scaled;
  readonly spanUnits: number;
  /** The drawn groups. */
  readonly groups: readonly Group[];
  readonly categories: readonly {
    readonly plan: CategoryPlan;
    readonly bars: readonly { readonly mark: CategoryRow; readonly slot: number }[];
    readonly pile: Pile | null;
  }[];
}

/** The reducers that give a value of the series; a new one is none of them until it is named here. */
const SINGLE: readonly Reducer[] = ['last', 'first', 'min', 'max'];

export interface BarchartModel {
  /** Each bar is a value that its series had, as a condition compares it: not a mean, a sum or a count. */
  readonly single: boolean;
  /** `valueRange` unset here; the title is set per call. */
  readonly spec: BarchartSpec;
  /** `categoryRows(…).rows`, sorted. */
  readonly all: readonly CategoryRow[];
  readonly label: string | null;
  readonly duplicates: number;
  readonly conflicts: number;
  readonly query: Completeness;
  /** The baseline run's completeness; null without a baseline run. */
  readonly baseline: Completeness | null;
  readonly min: number | undefined;
  readonly max: number | undefined;
  /** The input, kept for `summaryFacts`. */
  readonly result: Exclude<ExploreResult, { kind: 'string' }>;
  /** The groups (T22 §4.9); null without `groupBy`. */
  readonly groups: GroupedModel | null;
}

export type BarchartFit =
  | {
      readonly notice: null;
      readonly cap: number;
      readonly spec: BarchartSpec;
      readonly data: Extract<FrameData, { kind: 'categories' }>;
      readonly coverage: Coverage;
      readonly rows: PanelRows;
      readonly facts: SummaryFacts;
      /**
       * The labels the fit took away (step 7): names first, so this fit never gives `values`
       * alone; the plan's contract keeps it for an engine whose names cost no value-axis room.
       */
      readonly hidden: 'none' | 'names' | 'namesValues' | 'values';
    }
  | {
      readonly notice: 'tooSmall';
      readonly cap: number;
      readonly text: string;
      readonly coverage: Coverage;
      readonly rows: PanelRows;
      readonly facts: SummaryFacts;
    }
  | {
      readonly notice: 'groupedPending';
      readonly cap: number;
      readonly text: string;
      readonly coverage: Coverage;
      readonly rows: PanelRows;
      readonly facts: SummaryFacts;
      readonly grouped: GroupedFit;
      readonly planned: {
        readonly data: Extract<FrameData, { kind: 'categories' }>;
        readonly rows: PanelRows;
        readonly coverage: Coverage;
      };
    };

/**
 * The rows of `r` once per result and options (plan §3.4): `barchartOptions`, the unit (the
 * panel's, resolved by `panelUnits`: `/s` after a rate rewrite when none is stored), the spec
 * (thresholds as seam lines when the panel has them; ghost and anomaly off: `CategoryChart` sets
 * them, Part 3a §3.6), and `categoryRows` with the reducer, label, sort and
 * thresholds. `base`, the baseline run's result (Part 3a §3.8), sets each row's baseline by key and
 * the model's `baseline` completeness. With `groupBy` (§4.1), the effective label is never the
 * group label, and the model holds the groups, the group cap and the sorted categories.
 */
export function barchartModel(
  r: Exclude<ExploreResult, { kind: 'string' }>,
  o: {
    readonly title: string;
    /** The resolved value unit (`panelUnits(…, 'barchart', rateApplied).value`, T22-015). */
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    /** The panel's legend name template (#204): the marks' base names; absent = none. */
    readonly legendFormat?: string | null;
    readonly base?: Exclude<ExploreResult, { kind: 'string' }> | null;
    /** The panel's field settings (#565); absent: none. */
    readonly fields?: PlanFields | undefined;
  },
): BarchartModel {
  const b = barchartOptions(o.options);
  const { unit } = o;
  const spec: BarchartSpec = {
    kind: 'barchart',
    title: o.title,
    unit,
    orientation: b.orientation,
    valueLabels: b.valueLabels,
    ...(o.thresholds === null ? {} : { thresholds: thresholdLines(o.thresholds, unit) }),
    ghost: false,
    anomaly: false,
  };
  const base = o.base ?? null;
  const c = categoryRows(r, base, {
    reducer: b.reducer,
    categoryBy: b.categoryBy,
    sort: b.sort,
    thresholds: o.thresholds,
    legendFormat: o.legendFormat ?? null,
    exclude: b.groupBy,
  });
  // A new name comes after the sort: it moves no bar and changes no colour (T28-006). The colours are settled over every
  // bar before the cap, so the panel's size changes none (ADR-0095).
  const f = markFields(c.rows, o.fields, unit);
  const rows = mappedMarks(withDistinct(f === null ? c.rows : c.rows.map(f.shown)), f);
  return {
    // An instant answer and a scalar aren't reduced.
    single: SINGLE.includes(b.reducer) || r.kind !== 'series' || r.source === 'instant',
    spec: f?.formats === undefined ? spec : { ...spec, fieldFormat: f.formats },
    all: rows,
    label: c.label,
    duplicates: c.duplicates,
    conflicts: c.conflicts,
    query: r.completeness,
    baseline: base?.completeness ?? null,
    min: b.min,
    max: b.max,
    result: r,
    groups: b.groupBy === null ? null : groupedModel(rows, c.label, b.groupBy, b.groupMode, b.sort),
  };
}

/** The groups of `rows` (§4.1 steps 3 to 8): keys, group order, the group cap and the categories. */
function groupedModel(
  rows: readonly CategoryRow[],
  label: string | null,
  by: string,
  mode: GroupMode,
  sort: ReturnType<typeof barchartOptions>['sort'],
): GroupedModel {
  const marks = groupMarks(rows, by, label);
  const groups = groupOrder(marks, by);
  const cap = capGroups(marks, groups, mode);
  return { by, mode, marks, groups, cap, categories: categoryPlans(marks, cap, mode, sort, label) };
}

const NOTHING_KEPT = Object.freeze({ min: false, max: false, worst: 0 });

/** [min(0, drawn finite, thresholds), max(0, …)]: the auto range `options.min`/`max` resolve over. */
function autoRange(spec: BarchartSpec, drawn: readonly CategoryRow[]): ValueRange {
  let min = 0;
  let max = 0;
  const values = [...drawn.map((r) => r.value), ...(spec.thresholds ?? []).map((l) => l.value)];
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min, max };
}

/**
 * The fit of `m` in a `size` cell (plan §3.4): the cap at the category extent (`categoryExtent`,
 * `barCap`); `tooSmall` below a cap of 2 (1 for a single row); the capped rows, the fixed range
 * and the coverage; then, while the plot is shorter than `minPlotPx` along the value axis (the
 * shared `barLayout`), the names are hidden, then the value labels, then `tooSmall`. Every
 * `tooSmall` draws nothing: its coverage and rows count no row as drawn. `measure` is the axis
 * font's text width.
 */
export function fitBarchart(
  m: BarchartModel,
  size: { readonly width: number; readonly height: number },
  measure: (text: string) => number,
): BarchartFit {
  if (m.groups !== null) return fitGrouped(m, m.groups, size, measure);
  const { width, height } = size;
  const { unit, fieldFormat: formats } = m.spec;
  const n = m.all.length;
  const cap = barCap(categoryExtent(m.spec, width, height));
  const facts = summaryFacts('barchart', m.spec.title, m.result, m.all, unit, m.baseline, formats);
  const coverageOf = (drawn: Capped<CategoryRow>, outside: number): Coverage =>
    categoryCoverage({
      all: m.all,
      capped: drawn,
      query: m.query,
      baseline: m.baseline,
      outside,
      duplicates: m.duplicates,
      conflicts: m.conflicts,
    });
  const tooSmall = (): BarchartFit => ({
    notice: 'tooSmall',
    cap,
    text: tooSmallText(m.all, unit, formats),
    coverage: coverageOf({ drawn: [], kept: NOTHING_KEPT }, 0),
    rows: panelRows('barchart', m.all, [], unit, formats),
    facts,
  });
  if ((n >= 2 && cap < 2) || (n === 1 && cap < 1)) return tooSmall();
  const capped = capMarks(m.all, cap);
  const drawn = capped.drawn;
  const valueRange =
    m.min === undefined && m.max === undefined
      ? undefined
      : resolveBounds(m.min, m.max, autoRange(m.spec, drawn));
  const coverage = coverageOf(capped, outsideCount(drawn, valueRange ?? null));
  let spec: BarchartSpec = valueRange === undefined ? m.spec : { ...m.spec, valueRange };
  const least = minPlotPx(measure);
  const along = (s: BarchartSpec): number => {
    const p = barLayout(s, drawn, width, height, measure).plot;
    return s.orientation === 'horizontal' ? p.width : p.height;
  };
  let hidden: Extract<BarchartFit, { notice: null }>['hidden'] = 'none';
  if (along(spec) < least) {
    spec = { ...spec, names: 'hidden' };
    hidden = 'names';
    if (along(spec) < least && spec.valueLabels) {
      spec = { ...spec, valueLabels: false };
      hidden = 'namesValues';
    }
    if (along(spec) < least) return tooSmall();
  }
  return {
    notice: null,
    cap,
    spec,
    data: { kind: 'categories', categories: drawn, coverage },
    coverage,
    rows: panelRows('barchart', m.all, drawn, unit, formats),
    facts,
    hidden,
  };
}

/** The least category band, CSS px (T22-004). */
const BAND_PX = 14;
const ZERO: Scaled = scaledSum([]);
const ONE: Scaled = scaledSum([1]);

const abs = (x: Scaled): Scaled => (x.sum < 0 ? { scale: x.scale, sum: -x.sum } : x);

/** A finite number: ±`MAX_VALUE` in place of ±∞. */
const finite = (v: number): number =>
  Number.isFinite(v) ? v : v < 0 ? -Number.MAX_VALUE : Number.MAX_VALUE;

/** The positive and the negative pile of `c`: Σ⁺ and Σ⁻ of its finite parts. */
function sides(c: CategoryPlan): { up: Scaled; down: Scaled } {
  const values = c.marks.map((x) => x.row.value);
  return {
    up: scaledSum(values.filter((v) => v >= 0)),
    down: scaledSum(values.filter((v) => v < 0)),
  };
}

/** The worst non-OK state of `states`; null when none is. */
function worstState(states: readonly (State | null)[]): ThresholdState | null {
  let worst: ThresholdState | null = null;
  for (const s of states)
    if (
      (s === 'watch' || s === 'degraded' || s === 'failing') &&
      (worst === null || SEVERITY[s] > SEVERITY[worst])
    )
      worst = s;
  return worst;
}

/**
 * The fit of a grouped model in a `size` cell (§4.3): the band (grouped: max(14, 6 × drawn groups)),
 * the cap and `tooSmall` as today over the categories; the category cap on the totals (T22-006);
 * percent falls back to stacked for the panel when a drawn part is negative or not finite; the
 * domain ends (fixed bounds, else min(0, …) and max(0, …) over the thresholds and the drawn marks or
 * pile ends; percent [0, 1]), the value scale M bounding every end, mark and pile end, and the
 * domain in units; the label stages on one axis row per category; then the bars or the piles, and
 * what E2 will draw (`planned`). Until E2 the fit is `groupedPending`, drawing nothing.
 */
function fitGrouped(
  m: BarchartModel,
  g: GroupedModel,
  size: { readonly width: number; readonly height: number },
  measure: (text: string) => number,
): BarchartFit {
  const { width, height } = size;
  const { unit, fieldFormat: formats } = m.spec;
  const band =
    g.mode === 'grouped' ? Math.max(BAND_PX, GROUP_BAND_PX * g.cap.drawn.length) : BAND_PX;
  const cap = barCap(categoryExtent(m.spec, width, height), band);
  const facts = summaryFacts('barchart', m.spec.title, m.result, m.all, unit, m.baseline, formats);
  const coverageOf = (drawn: readonly CategoryRow[], outside: number): Coverage =>
    categoryCoverage({
      all: m.all,
      capped: { drawn: [...drawn], kept: NOTHING_KEPT },
      query: m.query,
      baseline: m.baseline,
      outside,
      duplicates: m.duplicates,
      conflicts: m.conflicts,
    });
  const nothing = coverageOf([], 0);
  const none = panelRows('barchart', m.all, [], unit, formats);
  const tooSmall = (): BarchartFit => ({
    notice: 'tooSmall',
    cap,
    text: tooSmallText(m.all, unit, formats),
    coverage: nothing,
    rows: none,
    facts,
  });
  const n = g.categories.length;
  if ((n >= 2 && cap < 2) || (n === 1 && cap < 1)) return tooSmall();
  const catCap = capMarks(g.categories, cap, (a, b) => compareScaled(a.total, b.total));
  const drawn = catCap.drawn;
  const fallback =
    g.mode === 'percent' &&
    drawn.some((c) => c.marks.some((x) => !Number.isFinite(x.row.value) || x.row.value < 0));
  const mode: GroupMode = fallback ? 'stacked' : g.mode;
  const percent = mode === 'percent';
  const stacked = mode !== 'grouped';
  const piles = drawn.map(sides);
  // The domain ends (Scaled): fixed bounds, else the auto range over what is drawn.
  let lo = ZERO;
  let hi = percent ? ONE : ZERO;
  const widen = (x: Scaled): void => {
    if (compareScaled(x, lo) < 0) lo = x;
    if (compareScaled(x, hi) > 0) hi = x;
  };
  const markValues = (): Scaled[] =>
    drawn.flatMap((c) => c.marks.map((x) => scaledSum([x.row.value])));
  if (!percent) {
    for (const l of m.spec.thresholds ?? []) widen(scaledSum([l.value]));
    if (stacked) for (const p of piles) [p.up, p.down].forEach(widen);
    else markValues().forEach(widen);
  }
  const fixed =
    percent || (m.min === undefined && m.max === undefined)
      ? null
      : resolveBounds(m.min, m.max, { min: scaledValue(lo).value, max: scaledValue(hi).value });
  if (fixed !== null) {
    lo = scaledSum([finite(fixed.min)]);
    hi = scaledSum([finite(fixed.max)]);
  }
  // M bounds every domain end, mark and pile end, before any layout arithmetic. With fixed bounds
  // the domain ends alone set it: every mark and pile end is clamped to them before it is put in
  // units (`stackPile`, `toUnits`), so a nonzero fixed span never underflows to 0.
  let big = abs(lo);
  const grow = (x: Scaled): void => {
    if (compareScaled(abs(x), big) > 0) big = abs(x);
  };
  grow(hi);
  if (!percent && fixed === null) {
    if (stacked) for (const p of piles) [p.up, p.down].forEach(grow);
    else markValues().forEach(grow);
  }
  const valueScale = compareScaled(big, ZERO) > 0 ? big : ONE;
  const domain: ValueRange = { min: inUnits(lo, valueScale), max: inUnits(hi, valueScale) };
  const spanUnits = domain.max - domain.min;
  const clampLo = lo;
  const clampHi = hi;
  const toUnits = (x: Scaled): number => {
    let y = x;
    if (fixed !== null) {
      if (compareScaled(y, clampLo) < 0) y = clampLo;
      else if (compareScaled(y, clampHi) > 0) y = clampHi;
    }
    return inUnits(y, valueScale);
  };
  // One axis row per drawn category, valued by its domain end in units, for the label stages.
  const axisRows: CategoryRow[] = drawn.map((c, i) => {
    const p = piles[i] ?? { up: ZERO, down: ZERO };
    const end = Number.isNaN(c.value)
      ? NaN
      : percent
        ? 1
        : stacked
          ? toUnits(compareScaled(abs(p.down), p.up) > 0 ? p.down : p.up)
          : toUnits(scaledSum([c.value]));
    return {
      key: c.key,
      labels: {},
      name: c.name,
      value: end,
      state: c.state,
      baseline: null,
      anomaly: null,
      members: null,
    };
  });
  let spec: BarchartSpec = m.spec;
  const least = minPlotPx(measure);
  const alongOf = (s: BarchartSpec): number => {
    const p = barLayout(s, axisRows, width, height, measure).plot;
    return s.orientation === 'horizontal' ? p.width : p.height;
  };
  if (alongOf(spec) < least) {
    spec = { ...spec, names: 'hidden' };
    if (alongOf(spec) < least && spec.valueLabels) spec = { ...spec, valueLabels: false };
    if (alongOf(spec) < least) return tooSmall();
  }
  const bounds = fixed === null ? null : { min: lo, max: hi };
  const o: PileOptions = { along: alongOf(spec), domain, spanUnits, percent, valueScale, bounds };
  const slotOf = new Map(g.cap.drawn.map((x, i) => [x.key, i]));
  const categories = drawn.map((plan) =>
    stacked
      ? { plan, bars: [], pile: stackPile(plan, g.cap.drawn, o) }
      : {
          plan,
          bars: plan.marks.map((x) => ({ mark: x.row, slot: slotOf.get(x.groupKey) ?? -1 })),
          pile: null,
        },
  );
  const rows: CategoryRow[] = categories.flatMap((c) =>
    c.pile === null
      ? c.bars.map((b) => b.mark)
      : [...c.pile.up, ...c.pile.down].map((s) => s.mark).concat(c.pile.noData),
  );
  const outside = bounds === null ? 0 : outsideOf(drawn, stacked, bounds);
  const worst = worstState(g.categories.map((c) => c.state));
  const shown = new Set(drawn.map((c) => c.key));
  const categoryCounts: CapCounts = {
    total: n,
    drawn: drawn.length,
    keptMin: catCap.kept.min,
    keptMax: catCap.kept.max,
    keptWorst: catCap.kept.worst,
    omittedWorst:
      worst === null
        ? 0
        : g.categories.filter((c) => c.state === worst && !shown.has(c.key)).length,
    worstState: worst,
  };
  const coverage: Coverage = {
    ...coverageOf(rows, outside),
    categories: categoryCounts,
    ...(g.cap.coverage === null ? {} : { groups: g.cap.coverage }),
  };
  return {
    notice: 'groupedPending',
    cap,
    text: t('chart.bar.groupedPending'),
    coverage: nothing,
    rows: none,
    facts,
    grouped: {
      mode,
      percentFallback: fallback,
      band,
      domain,
      valueScale,
      spanUnits,
      groups: g.cap.drawn,
      categories,
    },
    planned: {
      data: { kind: 'categories', categories: rows, coverage },
      rows: panelRows('barchart', m.all, rows, unit, formats),
      coverage,
    },
  };
}

/**
 * The drawn values outside the fixed bounds (unclamped, `compareScaled`): grouped, each bar;
 * stacked, each part whose cumulative end (from 0, in group order, each sign apart) lies outside.
 */
function outsideOf(
  drawn: readonly CategoryPlan[],
  stacked: boolean,
  b: { readonly min: Scaled; readonly max: Scaled },
): number {
  const out = (x: Scaled): boolean => compareScaled(x, b.min) < 0 || compareScaled(x, b.max) > 0;
  let count = 0;
  for (const c of drawn) {
    if (!stacked) {
      for (const x of c.marks)
        if (Number.isFinite(x.row.value) && out(scaledSum([x.row.value]))) count += 1;
      continue;
    }
    for (const up of [true, false]) {
      const parts: number[] = [];
      for (const x of c.marks) {
        const v = x.row.value;
        if (!Number.isFinite(v) || v >= 0 !== up) continue;
        parts.push(v);
        if (out(scaledSum(parts))) count += 1;
      }
    }
  }
  return count;
}
