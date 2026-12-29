/**
 * The bar gauge's plan (T22-028 to T22-030, ADR-0047): `bargaugeModel` computes every row and the
 * shared scale once per result and options, without a size; `fitBargauge` caps the rows for the
 * measured cell (2 000 virtualised rows horizontally, the columns the width holds vertically) and
 * gives the frame's spec and data, the coverage, the table view's rows and the summary facts.
 * `lcdStates` is the LCD mode's segment rule (`gaugeLayout.ts`'s `lcdCount` and `lcdValue`).
 */
import type { VisOptions } from '../api/types';
import { bargaugeOptions } from '../boards/options';
import type { Completeness } from '../data/decode';
import type { CategoryRow, Coverage, FrameData, State } from '../data/frames';
import type { BargaugeSpec, SummaryFacts, Unit, ValueRange } from '../engine/api';
import {
  gaugeCap,
  gaugeLayout,
  lcdCount,
  lcdValue,
  MIN_TRACK,
  rowMin,
  specThresholds,
  trackLength,
} from '../engine/canvas2d/gaugeLayout';
import type { Measure } from '../engine/canvas2d/text';
import { space } from '../styles/tokens';
import { withDistinct } from './distinctColours';
import type { ExploreResult } from './autovis';
import {
  capMarks,
  categoryCoverage,
  categoryRows,
  resolveBounds,
  rowCells,
  summaryFacts,
  TABLE_COLUMNS,
  tooSmallText,
  type Capped,
  withTexts,
  type PanelRows,
} from './reduce';
import { niceMax } from './scale';
import { formatValue } from '../i18n/format';
import { tileSpec, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { formatMark, formatOf } from './fieldFormat';
import { plainFormat } from './mappedLooks';
import { stateOf, thresholdLines, type Thresholds } from './thresholds';
import {
  judgedMarks,
  mappedMarks,
  markFields,
  outsideOwn,
  ownScales,
  type PlanFields,
} from './tileFields';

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

/** failing 3, degraded 2, watch 1, ok 0; unknown or none −1. */
function rank(s: State | null): number {
  switch (s) {
    case 'failing':
      return 3;
    case 'degraded':
      return 2;
    case 'watch':
      return 1;
    case 'ok':
      return 0;
    default:
      return -1;
  }
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `worst` (T22-028): the worst state first, then the value descending (NaN last), name, key. */
export function sortWorst(rows: readonly CategoryRow[]): CategoryRow[] {
  return [...rows].sort((a, b) => {
    const d = rank(b.state) - rank(a.state);
    if (d !== 0) return d;
    const an = Number.isNaN(a.value);
    const bn = Number.isNaN(b.value);
    if (an !== bn) return an ? 1 : -1;
    if (!an && a.value !== b.value) return a.value > b.value ? -1 : 1;
    return order(a.name, b.name) || order(a.key, b.key);
  });
}

/** `marks`, what `rows` show, the worst first: by the states they show, and by the names before any display name. */
function worstFirst(rows: readonly CategoryRow[], marks: readonly CategoryRow[]): CategoryRow[] {
  const byKey = new Map(marks.map((m) => [m.key, m]));
  const judged = rows.map((r) => ({ ...r, state: byKey.get(r.key)?.state ?? null }));
  return sortWorst(judged).flatMap((r) => byKey.get(r.key) ?? []);
}

/**
 * The shared scale (T22-028): `resolveBounds(min, max, auto)` with auto [0, or the least finite
 * value when it is negative; `niceMax` over the values and the threshold steps]. A bound pair that
 * leaves no span (min ≥ max) keeps min and takes max = min + 1.
 */
export function bargaugeScale(
  rows: readonly { readonly value: number }[],
  thresholds: Thresholds | null,
  unit: Unit,
  bounds: { readonly min: number | undefined; readonly max: number | undefined },
): ValueRange {
  let least = 0;
  for (const r of rows) if (Number.isFinite(r.value)) least = Math.min(least, r.value);
  const max = niceMax(
    rows.map((r) => r.value),
    (thresholds?.steps ?? []).map((s) => s.value),
    unit,
  );
  const s = resolveBounds(bounds.min, bounds.max, { min: least, max });
  return s.min < s.max ? s : { min: s.min, max: s.min + 1 };
}

/**
 * The rows of `r` once per result and options: `bargaugeOptions`, the unit (the panel's, resolved
 * by `panelUnits`), `categoryRows` with the reducer, label, sort (`worst` after the states) and
 * thresholds, and the spec with the shared scale and the threshold steps.
 */
export function bargaugeModel(
  r: Exclude<ExploreResult, { kind: 'string' }>,
  o: {
    readonly title: string;
    readonly unit: Unit;
    readonly options: VisOptions | undefined;
    readonly thresholds: Thresholds | null;
    /** The panel has thresholds, and none is in force. */
    readonly unjudged?: boolean;
    readonly legendFormat?: string | null;
    /** The panel's field settings (#565); absent: none. */
    readonly fields?: PlanFields | undefined;
  },
): BargaugeModel {
  const b = bargaugeOptions(o.options);
  const c = categoryRows(r, null, {
    reducer: b.reducer,
    categoryBy: b.categoryBy,
    sort: b.sort === 'worst' ? 'none' : b.sort,
    thresholds: o.thresholds,
    legendFormat: o.legendFormat ?? null,
  });
  const th = o.thresholds;
  // The rows on a scale of their own leave the shared one (#565); a new name moves no row.
  const f = markFields(c.rows, o.fields, o.unit);
  const { shared, scales } = ownScales(
    c.rows,
    f,
    o.fields,
    { min: b.min, max: b.max, target: null, thresholds: th },
    (i) => bargaugeScale([{ value: i.values[0] ?? NaN }], i.thresholds, i.unit, i),
    () => [],
    (values) =>
      bargaugeScale(
        values.map((value) => ({ value })),
        th,
        o.unit,
        { min: b.min, max: b.max },
      ),
  );
  const rows = f === null ? c.rows : judgedMarks(c.rows, f);
  const marks = mappedMarks(withDistinct(f === null ? rows : rows.map(f.shown)), f);
  const all = b.sort === 'worst' ? worstFirst(rows, marks) : marks;
  const spec: BargaugeSpec = {
    kind: 'bargauge',
    title: o.title,
    unit: o.unit,
    orientation: b.orientation,
    mode: b.mode,
    track: b.track,
    scale: shared,
    ...(th === null || th.steps.length === 0
      ? {}
      : { thresholds: thresholdLines(th, o.unit), direction: th.direction }),
    ...(o.unjudged === true ? { unjudged: true } : {}),
    ...(f?.formats === undefined ? {} : { fieldFormat: f.formats }),
    ...(scales === undefined ? {} : { tileScale: scales }),
  };
  return {
    spec,
    all,
    label: c.label,
    duplicates: c.duplicates,
    conflicts: c.conflicts,
    query: r.completeness,
    baseline: null,
    thresholds: th,
    result: r,
  };
}

/**
 * The table view's and CSV's rows (T22-030): `name, value, min, max, state, drawn`, one per row of
 * `all` in order, each with its own scale; the numbers raw (`String(v)`, NaN empty) as T22-013 has them, or
 * as the bars show them where they have formats of their own (`rowCells`).
 */
export function bargaugeRows(
  all: readonly CategoryRow[],
  drawn: readonly CategoryRow[],
  spec: BargaugeSpec,
): PanelRows {
  const shown = new Set(drawn.map((d) => d.key));
  const formatted = spec.fieldFormat !== undefined || spec.tileScale !== undefined;
  const rows: PanelRows = {
    columns: TABLE_COLUMNS.bargauge,
    rows: all.map((mark) => {
      const on = shown.has(mark.key);
      const { scale, unit } = tileSpec(spec, mark.key);
      const format = formatOf(spec.fieldFormat, mark.key, spec.unit);
      return {
        key: mark.key,
        mark,
        drawn: on,
        shownAs: on ? mark.name : '',
        ...rowCells(
          [
            mark.name,
            mark.value,
            scale.min,
            scale.max,
            mark.state ?? unjudgedText(spec, mark.key) ?? '',
            on ? 'yes' : 'no',
          ],
          !formatted
            ? null
            : (v, i) => (i === 1 ? formatMark(v, plainFormat(format), '') : formatValue(v, unit)),
        ),
      };
    }),
  };
  return withTexts(rows, spec.fieldFormat);
}

const NOTHING_KEPT = Object.freeze({ min: false, max: false, worst: 0 });

/**
 * The fit of `m` in a `size` cell (T22-029): the cap (`gaugeCap`: 2 000 rows horizontally, the
 * 24 px columns the width holds vertically) through `capMarks`; then while the track is shorter
 * than `MIN_TRACK` the names are hidden, then `tooSmall`; `tooSmall` also when the cell holds no
 * row. Every `tooSmall` draws nothing: its coverage and rows count no row as drawn. `measure` is the
 * bar font's text width.
 */
export function fitBargauge(
  m: BargaugeModel,
  size: { readonly width: number; readonly height: number },
  measure: Measure,
): BargaugeFit {
  const { width, height } = size;
  const { scale, unit, title, fieldFormat, tileScale } = m.spec;
  const n = m.all.length;
  const cap = gaugeCap(m.spec, width);
  const facts = summaryFacts('bargauge', title, m.result, m.all, unit, null, fieldFormat);
  const coverageOf = (drawn: Capped<CategoryRow>): Coverage =>
    categoryCoverage({
      all: m.all,
      capped: drawn,
      query: m.query,
      baseline: null,
      outside: outsideOwn(drawn.drawn, scale, tileScale),
      duplicates: m.duplicates,
      conflicts: m.conflicts,
    });
  const tooSmall = (): BargaugeFit => ({
    notice: 'tooSmall',
    cap,
    text: tooSmallText(m.all, unit, fieldFormat),
    coverage: coverageOf({ drawn: [], kept: NOTHING_KEPT }),
    rows: bargaugeRows(m.all, [], m.spec),
    facts,
  });
  const horizontal = m.spec.orientation === 'horizontal';
  if (n > 0 && cap < 1) return tooSmall();
  if (horizontal && height < rowMin(m.spec) + 2 * space['1']) return tooSmall();
  const capped = capMarks(m.all, cap);
  const drawn = capped.drawn;
  let spec = m.spec;
  if (trackLength(gaugeLayout(spec, drawn, width, height, measure)) < MIN_TRACK) {
    spec = { ...spec, names: 'hidden' };
    if (trackLength(gaugeLayout(spec, drawn, width, height, measure)) < MIN_TRACK) {
      return tooSmall();
    }
  }
  const coverage = coverageOf(capped);
  return {
    notice: null,
    cap,
    spec,
    data: { kind: 'categories', categories: drawn, coverage },
    coverage,
    rows: bargaugeRows(m.all, drawn, m.spec),
    facts,
  };
}

/**
 * The LCD segments of a row (T22-030): 4 px segments with 2 px gaps along a `trackPx` track; each
 * lit one (its centre at or below the value) takes the state of its own scale position (`ok`
 * without thresholds: the series colour), an unlit one is null (the track).
 */
export function lcdStates(spec: BargaugeSpec, trackPx: number, value: number): (State | null)[] {
  const th = specThresholds(spec);
  const out: (State | null)[] = [];
  const n = lcdCount(trackPx);
  for (let i = 0; i < n; i++) {
    const at = lcdValue(i, trackPx, spec.scale);
    out.push(
      Number.isFinite(value) && at <= value
        ? th === null
          ? 'ok'
          : (stateOf(th, at) ?? 'ok')
        : null,
    );
  }
  return out;
}
