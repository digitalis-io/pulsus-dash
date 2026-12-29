/**
 * The pie plan (T22 §4.1, T22-004, T22-009; #175): `piePlan` reduces, names and sorts the parts
 * once per result and options, as the bar chart does, then runs the guard on every part before any
 * cap: more than 6 parts, a negative or non-finite part, or a total of 0 is planned as a bar chart
 * with its notice. `fitPie` merges, for the room that the cell surely leaves the pie (`pieRoom`), every wedge whose
 * arc would be under 6 CSS px into one `other (n)` aggregate, drawn last, and gives the frame data, coverage, table
 * rows and facts. Pure, the main thread.
 */
import type { VisOptions } from '../api/types';
import { isChartSort } from '../boards/options';
import type { Completeness } from '../data/decode';
import type { CategoryMember, CategoryRow, Coverage, Mark } from '../data/frames';
import type { FieldFormat, PieSpec, PieStyle, SummaryFacts, Unit } from '../engine/api';
import {
  OTHER_PIE_KEY,
  pieArcRadius,
  pieShare,
  pieSum,
  pieWhole,
} from '../engine/canvas2d/pieLayout';
import { t } from '../i18n/t';
import { size, space } from '../styles/tokens';
import { glyphState } from '../theme/stateColours';
import type { ExploreResult } from './autovis';
import { barchartModel, type BarchartModel } from './barchart';
import { withDistinct } from './distinctColours';
import { categoryCoverage, categoryRows, panelRows, summaryFacts, type PanelRows } from './reduce';
import { isPlainFormat, mappedMarks, markFields, type PlanFields } from './tileFields';
import type { Thresholds } from './thresholds';

export { OTHER_PIE_KEY } from '../engine/canvas2d/pieLayout';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

/** The most parts a pie draws (T22-009). */
export const PIE_MAX_PARTS = 6;
/** A wedge whose arc is under this many CSS px joins `other (n)` (T22-004). */
export const MIN_ARC_PX = 6;
/** The styles, in the order the editor lists them; the default is `dial` (owner decision 2026-12-27). */
export const PIE_STYLES: readonly PieStyle[] = ['clean', 'dial', 'raised', '3d'];

export type PieGuard =
  { readonly kind: 'pie' } | { readonly kind: 'bars'; readonly notice: string };

/**
 * T22-009 over every part: more than 6 → `N parts: shown as bars`; a negative or non-finite part
 * → `Negative or missing parts: shown as bars`; a total of 0 → `All parts are 0: shown as bars`.
 */
export function pieGuard(all: readonly Mark[]): PieGuard {
  if (all.length > PIE_MAX_PARTS) {
    return { kind: 'bars', notice: t('pie.guard.parts', { n: all.length }) };
  }
  if (all.some((m) => !Number.isFinite(m.value) || m.value < 0)) {
    return { kind: 'bars', notice: t('pie.guard.negative') };
  }
  // Every part is finite and ≥ 0 here, so the total is > 0 exactly when one part is (summing could
  // overflow to infinity).
  return all.some((m) => m.value > 0)
    ? { kind: 'pie' }
    : { kind: 'bars', notice: t('pie.guard.zero') };
}

export interface PieModel {
  /** The title is set per call. */
  readonly spec: PieSpec;
  /** Every part, sorted (`categoryRows`), with its colour among them (`withDistinct`). */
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

/** A pie's options with the T22 §6.1 defaults: `last`, the effective label, `valueDesc`, a `dial` donut, `percent`. */
export function pieOptions(o: VisOptions | undefined) {
  const labels = o?.labels;
  return {
    reducer: o?.reducer ?? 'last',
    categoryBy: o?.categoryBy ?? '',
    sort: isChartSort(o?.sort) ? o.sort : 'valueDesc',
    donut: o?.donut ?? true,
    style: PIE_STYLES.find((s) => s === o?.pieStyle) ?? 'dial',
    labels: labels === 'value' || labels === 'name' || labels === 'none' ? labels : 'percent',
    parts: o?.parts ?? false,
  } as const;
}

/**
 * The pie of `r` (T22 §4.1 step 1): the parts as the bar chart's rows (reducer, category label,
 * sort, thresholds, legend name), then the guard; a fallback is the bar chart of the same options
 * (the pie's keys the bar chart shares: `reducer`, `categoryBy`, `sort`), with the notice.
 */
export function piePlan(
  r: NonString,
  o: {
    readonly title: string;
    /** The resolved value unit (`panelUnits(…, 'pie', rateApplied).value`, T22-015). */
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    readonly legendFormat: string | null;
    /** The panel's field settings (#565); absent: none. */
    readonly fields?: PlanFields | undefined;
  },
): PiePlan {
  const p = pieOptions(o.options);
  const c = categoryRows(r, null, {
    reducer: p.reducer,
    categoryBy: p.categoryBy,
    sort: p.sort,
    thresholds: o.thresholds,
    legendFormat: o.legendFormat,
  });
  const guard = pieGuard(c.rows);
  if (guard.kind === 'bars') {
    const model = barchartModel(r, {
      title: o.title,
      unit: o.unit,
      options: { reducer: p.reducer, categoryBy: p.categoryBy, sort: p.sort },
      thresholds: o.thresholds,
      legendFormat: o.legendFormat,
      base: null,
      fields: o.fields,
    });
    return { kind: 'bars', model, notice: guard.notice };
  }
  const f = markFields(c.rows, o.fields, o.unit);
  // The chosen colours first (T28-004): the other slices take theirs of what is left. A new name changes neither
  // the order nor a colour (T28-006).
  const all = mappedMarks(withDistinct(f === null ? c.rows : c.rows.map(f.shown)), f);
  // `other (n)` and the total are no fields: they take what is set for all slices.
  const d = o.fields?.vis.fields?.defaults;
  const rest: FieldFormat = {
    unit: o.unit,
    decimals: d?.decimals ?? null,
    noValue: d?.noValue ?? null,
  };
  const formats = {
    ...f?.formats,
    ...(f === null || isPlainFormat(rest, o.unit) ? {} : { [OTHER_PIE_KEY]: rest }),
  };
  return {
    kind: 'pie',
    model: {
      spec: {
        kind: 'pie',
        title: o.title,
        unit: o.unit,
        donut: p.donut,
        style: p.style,
        labels: p.labels,
        ghost: false,
        anomaly: false,
        ...(Object.keys(formats).length === 0 ? {} : { fieldFormat: formats }),
      },
      all,
      label: c.label,
      duplicates: c.duplicates,
      conflicts: c.conflicts,
      query: r.completeness,
      result: r,
    },
  };
}

/** More characters than a number has: a mapping's text over it gives way to the names beside it (T28-005). */
const SHORT_TEXT = 8;
export const isLongText = (text: string | null | undefined): boolean =>
  Array.from(text ?? '').length > SHORT_TEXT;

/** Whether values of the pie can read as a long text: by the mappings, so that no refresh moves the legend. */
export const hasLongTexts = ({ fieldFormat }: PieSpec): boolean =>
  Object.values(fieldFormat ?? {}).some(
    (f) => f.mappings?.some((m) => isLongText(m.text)) === true,
  );

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * The least room that the legend leaves the pie in a `cell` (`PieChart.module.css` has the same numbers). What merges
 * into `other (n)` goes by it, never by the room that is left: a merge changes the legend's rows and names, these the
 * room, and near the limit the pie would come to rest nowhere. So the legend counts as large as it can be:
 *
 * - under the pie, a row for every part and one more, up to 60 % of the cell. `other (n)` takes at most a row for each
 *   of its members beside its own.
 * - beside it, all the width that it may have.
 */
export function pieRoom(cell: Size, parts: number, long: boolean): Size {
  const { width, height } = cell;
  if (width <= (long ? 520 : 360) && width * 4 <= height * 5) {
    const gap = width <= 360 ? space['2'] : space['3'];
    const legend = Math.min(0.6 * height, (parts + 1) * size['target-min']);
    return { width, height: Math.max(0, height - gap - legend) };
  }
  const legend = long ? 0.6 * width : Math.min(1.5 * size['sidebar-expanded'], width / 2);
  return { width: Math.max(0, width - space['4'] - legend), height };
}

export interface PieFit {
  readonly spec: PieSpec;
  /** The radius the thinnest wedge is measured on, CSS px (`pieArcRadius`). */
  readonly radius: number;
  /** The drawn wedges in draw order: the parts, then `other (n)` when any merged. */
  readonly data: {
    readonly kind: 'categories';
    readonly categories: readonly CategoryRow[];
    readonly coverage: Coverage;
  };
  readonly coverage: Coverage;
  readonly rows: PanelRows;
  readonly facts: SummaryFacts;
}

const NOTHING_KEPT = Object.freeze({ min: false, max: false, worst: 0 });

/** Whether a part's state would go unseen in `other (n)`. */
const nonOk = (m: Mark): boolean => glyphState(m) !== null;

/**
 * The wedges of `all` at radius `r` (T22-004): every part whose arc 2πr × share is under 6 px joins
 * one `other (n)` row, keyed `other:pie`, valued by its members' sum and drawn last; a single small
 * part makes `other (1)`, so no wedge is too thin to see or pick. The share is overflow-safe
 * (`pieShare`). A non-OK part never merges: its state stays visible (T22-023).
 */
export function pieWedges(all: readonly CategoryRow[], r: number): CategoryRow[] {
  const whole = pieWhole(all.map((m) => m.value));
  const small = (m: CategoryRow): boolean =>
    whole.sum > 0 && 2 * Math.PI * r * pieShare(m.value, whole) < MIN_ARC_PX && !nonOk(m);
  const merged = all.filter(small);
  if (merged.length === 0) return [...all];
  const members: CategoryMember[] = merged.map((m) => ({
    key: m.key,
    labels: m.labels,
    name: m.name,
    value: m.value,
  }));
  const other: CategoryRow = {
    key: OTHER_PIE_KEY,
    labels: {},
    name: t('pie.other', { n: merged.length }),
    // Overflow-safe: the true sum, or the largest member when that overflows (`pieValueText` then
    // reads `≥`); the wedge's share is its members' (`pieRowShare`), never this value's.
    value: pieSum(merged.map((m) => m.value)).value,
    state: null,
    baseline: null,
    anomaly: null,
    members,
  };
  return [...all.filter((m) => !small(m)), other];
}

/**
 * The fit of `m` in a pie area of at least `room` (`pieRoom`): the radius, the wedges, the coverage (every part is drawn, a
 * merged one inside `other (n)`, so the meter reads `100 %`), the table rows and the facts.
 */
export function fitPie(m: PieModel, room: Size): PieFit {
  const radius = pieArcRadius(room.width, room.height, m.spec.style ?? 'dial');
  const categories = pieWedges(m.all, radius);
  const coverage = categoryCoverage({
    all: m.all,
    capped: { drawn: [...m.all], kept: NOTHING_KEPT },
    query: m.query,
    baseline: null,
    outside: 0,
    duplicates: m.duplicates,
    conflicts: m.conflicts,
  });
  return {
    spec: m.spec,
    radius,
    data: { kind: 'categories', categories, coverage },
    coverage,
    rows: panelRows('pie', m.all, categories, m.spec.unit, m.spec.fieldFormat),
    facts: summaryFacts(
      'pie',
      m.spec.title,
      m.result,
      m.all,
      m.spec.unit,
      null,
      m.spec.fieldFormat,
    ),
  };
}
