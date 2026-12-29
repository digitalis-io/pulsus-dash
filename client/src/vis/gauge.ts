/**
 * The gauge and bullet plans (T22 §4.8, T22-031 to T22-033; #430): two kinds over the stat's tiles
 * (`stats` frame: reduced, named, sorted, capped at 64, with the baseline run's values). Each plan
 * adds the shared scale (`gaugeScale`: `resolveBounds` over [0 or the least negative value,
 * `niceMax`], the target one of its inputs, a percent unit kept at 100 unless a value or the
 * target passes it), the threshold bands (`gaugeBands`) with each tile's band (`bandAt`), and for
 * a bullet the target and each tile's `vs target` text (`vsTarget`). Pure, the main thread; the
 * engine (and Canvas 2D) draws what it gives.
 */
import type { VisOptions } from '../api/types';
import { bulletOptions, gaugeOptions } from '../boards/options';
import type { Completeness } from '../data/decode';
import type { Coverage, StatTile } from '../data/frames';
import type {
  BulletSpec,
  GaugeRange,
  GaugeSpec,
  SummaryFacts,
  Unit,
  ValueRange,
} from '../engine/api';
import { bandAt, tileSpec, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import type { State } from '../theme/stateEncoding';
import { withDistinct } from './distinctColours';
import type { ExploreResult } from './autovis';
import {
  categoryCoverage,
  focusOf,
  resolveBounds,
  rowCells,
  summaryFacts,
  TABLE_COLUMNS,
  withTexts,
  type PanelRows,
  type Sort,
} from './reduce';
import { niceMax } from './scale';
import { capTiles, tilesOf } from './stat';
import { baselineSpec, deltaText } from './statDelta';
import { formatField, formatMark, formatOf } from './fieldFormat';
import { plainFormat } from './mappedLooks';
import { knowsStates, stateOf, thresholdLines, type Thresholds } from './thresholds';
import {
  judgedMarks,
  mappedMarks,
  markFields,
  outsideOwn,
  ownScales,
  type PlanFields,
  type ScaleInput,
} from './tileFields';

export { bandAlpha, bandAt } from '../engine/canvas2d/gaugeTiles';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

/** A threshold band on the scale (T22-032, T22-033): `from` to `to`, in its state (`ok` below). */
export type GaugeBand = GaugeRange;

/**
 * A bullet tile's `vs target` (T22-033): the text, and the arrow's tone: the tile's state colour
 * when the miss is on the threshold's bad side (`direction`) and the state is not OK, else
 * `text-secondary`.
 */
export interface VsTarget {
  readonly text: string;
  readonly tone: State | 'secondary';
}

/** A drawn tile with its band (the index in the plan's `bands`, −1: none) and `vs target`. */
export interface GaugeTileModel {
  readonly tile: StatTile;
  readonly band: number;
  readonly vsTarget: VsTarget | null;
}

/** The parts both kinds' specs share (`GaugeSpec`, `BulletSpec` less their own members). */
type GaugeSpecBase = Omit<GaugeSpec, 'kind' | 'bands'>;

export interface GaugePlanOf<S> {
  readonly spec: S;
  /** The threshold bands over the scale; none without thresholds. */
  readonly bands: readonly GaugeBand[];
  readonly data: {
    readonly kind: 'stats';
    readonly tiles: readonly StatTile[];
    readonly coverage: Coverage;
  };
  /** The drawn tiles in sort order, with their bands and `vs target`. */
  readonly tiles: readonly GaugeTileModel[];
  /** Every tile before the cap, sorted. */
  readonly all: readonly StatTile[];
  /** `grid` whenever more than one tile is drawn. */
  readonly layout: 'single' | 'grid';
  /** `N series: shown as a grid` when a `single` panel has several; else null. */
  readonly notice: string | null;
  readonly coverage: Coverage;
  /** The baseline run's completeness; null without a baseline run. */
  readonly baseline: Completeness | null;
  /** The table view's and CSV's rows (T22-034). */
  readonly rows: PanelRows;
  /** The summary facts (T22-014), with the target in the current value's text. */
  readonly facts: SummaryFacts;
  /** The thresholds that judge its one tile (T28-003); of several, the panel's. */
  readonly thresholds: Thresholds | null;
}

export type GaugePlan = GaugePlanOf<GaugeSpec>;
export type BulletPlan = GaugePlanOf<BulletSpec>;

/** The cap of a percent unit's auto maximum (100, or 1 for `percentunit`); null for others. */
function percentCap(unit: Unit): number | null {
  if (unit.kind === 'percent') return 100;
  if (unit.kind === 'percentunit') return 1;
  return null;
}

const NO_UNIT: Unit = { kind: 'none' };

/**
 * The shared scale (T22 §4.8): `resolveBounds(min, max, auto)` with auto [0, or the least finite
 * value or target when it is negative; `niceMax` over the values, the target and the threshold
 * steps]. A percent unit's maximum stays 100 (1 for `percentunit`) unless a value or the target is
 * above it. A bound pair that leaves no span keeps min and takes max = min + 1.
 */
export function gaugeScale(
  values: Iterable<number>,
  o: {
    readonly unit: Unit;
    readonly min: number | undefined;
    readonly max: number | undefined;
    readonly target: number | null;
    readonly thresholds: Thresholds | null;
  },
): ValueRange {
  const inputs = [...values];
  if (o.target !== null) inputs.push(o.target);
  let least = 0;
  for (const v of inputs) if (Number.isFinite(v)) least = Math.min(least, v);
  const steps = (o.thresholds?.steps ?? []).map((s) => s.value);
  const cap = percentCap(o.unit);
  const over = cap !== null && inputs.some((v) => Number.isFinite(v) && v > cap);
  const top = cap !== null && !over ? cap : niceMax(inputs, steps, cap === null ? o.unit : NO_UNIT);
  const s = resolveBounds(o.min, o.max, { min: least, max: top });
  return s.min < s.max ? s : { min: s.min, max: s.min + 1 };
}

/**
 * The threshold bands over `scale` (T22-032, T22-033): the finite steps inside the scale split it
 * into bands, each in the state a value inside it has (`above`: from its lower edge, `below`: from
 * its upper edge, as `crosses` is inclusive), neighbours of one state merged. Empty without
 * thresholds.
 */
export function gaugeBands(th: Thresholds | null, scale: ValueRange): GaugeBand[] {
  // A band of a state that nobody here knows would look healthy.
  if (th === null || th.steps.length === 0 || !knowsStates(th)) return [];
  const cuts = [
    ...new Set(
      th.steps
        .map((s) => s.value)
        .filter((v) => Number.isFinite(v) && v > scale.min && v < scale.max),
    ),
  ].sort((a, b) => a - b);
  const edges = [scale.min, ...cuts, scale.max];
  const out: GaugeBand[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const from = edges[i] ?? scale.min;
    const to = edges[i + 1] ?? scale.max;
    const at = th.direction === 'above' ? from : to;
    const state = stateOf(th, at);
    const st: GaugeBand['state'] = state === null || state === 'unknown' ? 'ok' : state;
    const last = out[out.length - 1];
    if (last !== undefined && last.state === st) out[out.length - 1] = { ...last, to };
    else out.push({ from, to, state: st });
  }
  return out;
}
/**
 * A bullet tile's `vs target` (T22-033): `▲ 12 % vs target`, `▼ …` or `= 0 % vs target` from
 * (v − target)/|target|; the tone is the tile's state when the miss is on the thresholds' bad side
 * (above: v > target, below: v < target) and the state is not OK, else `secondary`. Null without a
 * target, for a zero target or for a value that is not finite.
 */
export function vsTarget(
  v: number,
  target: number | null,
  th: Thresholds | null,
  state: State | null = stateOf(th, v),
): VsTarget | null {
  const delta = deltaText(v, target);
  if (delta === null || target === null) return null;
  const bad = th !== null && (th.direction === 'above' ? v > target : v < target);
  const tone = bad && state !== null && state !== 'ok' ? state : 'secondary';
  return { text: t('gauge.vsTarget', { delta }), tone };
}

interface PlanInput {
  readonly title: string;
  /** The resolved value unit (`panelUnits`, T22-015). */
  readonly unit: Unit;
  readonly options: VisOptions | undefined;
  readonly thresholds: Thresholds | null;
  readonly legendFormat: string | null;
  readonly base: NonString | null;
  /** Without `base`: the baseline run is still out, or failed (#828). */
  readonly comparison?: GaugeSpecBase['comparison'];
  /** The panel's field settings (#565); absent: none. */
  readonly fields?: PlanFields | undefined;
}

interface Common {
  readonly reducer: VisOptions['reducer'] & {};
  readonly sort: Sort;
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly layout: 'single' | 'grid';
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly target: number | null;
}

/** The plan both kinds share: the tiles, the scale, the bands, the cap and the coverage. */
function planOf<S extends GaugeSpec | BulletSpec>(
  r: NonString,
  o: PlanInput,
  c: Common,
  specOf: (base: GaugeSpecBase) => S,
): GaugePlanOf<S> {
  const th = o.thresholds;
  const set = tilesOf(r, o.base, {
    reducer: c.reducer,
    sort: c.sort,
    thresholds: th,
    legendFormat: o.legendFormat,
  });
  // The tiles on a scale of their own leave the shared one (#565); each is judged by its field's thresholds.
  const f = markFields(set.tiles, o.fields, o.unit);
  const panel = { min: c.min, max: c.max, target: c.target, thresholds: th };
  const { shared: scale, scales } = ownScales(
    set.tiles,
    f,
    o.fields,
    panel,
    (i: ScaleInput) => gaugeScale(i.values, i),
    gaugeBands,
    (values) => gaugeScale(values, { unit: o.unit, ...panel }),
  );
  const own = f === null ? set.tiles : judgedMarks(set.tiles, f).map(f.shown);
  const all = mappedMarks(withDistinct(own), f);
  const capped = capTiles(all);
  const drawn = capped.drawn;
  const bands = gaugeBands(th, scale);
  const several = all.length > 1;
  const baseline = o.base?.completeness ?? null;
  const coverage = categoryCoverage({
    all,
    capped,
    query: r.completeness,
    baseline,
    outside: outsideOwn(drawn, scale, scales),
    duplicates: set.duplicates,
    conflicts: set.conflicts,
  });
  const layout = several ? 'grid' : 'single';
  const steps = th === null || th.steps.length === 0 ? null : th;
  const spec = specOf({
    title: o.title,
    unit: o.unit,
    scale,
    ranges: bands,
    ...(steps === null
      ? {}
      : { thresholds: thresholdLines(steps, o.unit), direction: steps.direction }),
    ...baselineSpec(c.baselineOffset, o.base !== null, o.comparison),
    ...(f?.formats === undefined ? {} : { fieldFormat: f.formats }),
    ...(scales === undefined ? {} : { tileScale: scales }),
  });
  return {
    spec,
    bands,
    data: { kind: 'stats', tiles: drawn, coverage },
    tiles: drawn.map((tile) => {
      const own = scales?.[tile.key];
      const aimed = own?.judged !== false && own?.noTarget !== true;
      const steps = f === null ? th : f.steps(tile.key);
      return {
        tile,
        band: bandAt(own?.ranges ?? bands, tile.value),
        vsTarget: aimed ? vsTarget(tile.value, c.target, steps, tile.state) : null,
      };
    }),
    all,
    layout,
    notice: c.layout === 'single' && several ? t('stat.grid', { n: all.length }) : null,
    coverage,
    baseline,
    rows: gaugeRows(all, drawn, spec, c.target),
    facts: gaugeFacts(r, o, all, spec, c.target, baseline),
    thresholds: f === null || several ? th : f.steps(all[0]?.key ?? ''),
  };
}

/**
 * The table view's and CSV's rows (T22-034): `name, value, target, min, max, state, baseline,
 * delta, drawn`, one per tile before the cap, each with its own scale; numbers raw (`String(v)`, NaN and
 * none empty) as T22-013 has them, or as the tiles show them where they have formats of their own
 * (`rowCells`); the delta the unqualified `deltaText`; the state of an unjudged tile says why it has none.
 */
export function gaugeRows(
  all: readonly StatTile[],
  drawn: readonly StatTile[],
  spec: GaugeSpec | BulletSpec,
  target: number | null,
): PanelRows {
  const shown = new Set(drawn.map((d) => d.key));
  const formatted = spec.fieldFormat !== undefined || spec.tileScale !== undefined;
  const rows: PanelRows = {
    columns: TABLE_COLUMNS.gauge,
    rows: all.map((mark) => {
      const on = shown.has(mark.key);
      const at = tileSpec(spec, mark.key);
      const { scale, unit } = at;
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
            at.kind === 'bullet' ? at.target : target,
            scale.min,
            scale.max,
            mark.state ?? unjudgedText(spec, mark.key) ?? '',
            mark.baseline,
            deltaText(mark.value, mark.baseline, format) ?? '',
            on ? 'yes' : 'no',
          ],
          !formatted
            ? null
            : (v, i) =>
                i === 3 || i === 4 ? formatValue(v, unit) : formatMark(v, plainFormat(format), ''),
        ),
      };
    }),
  };
  return withTexts(rows, spec.fieldFormat);
}

/** The summary facts (T22-014): the stat's, the current value's text with `target <v>` after it. */
function gaugeFacts(
  r: NonString,
  o: PlanInput,
  all: readonly StatTile[],
  spec: GaugeSpec | BulletSpec,
  target: number | null,
  baseline: Completeness | null,
): SummaryFacts {
  const f = summaryFacts('stat', o.title, r, all, o.unit, baseline, spec.fieldFormat);
  const focus = focusOf(all);
  if (target === null || f.current === null || focus === null) return f;
  const at = tileSpec(spec, focus.key);
  if (at.kind === 'bullet' && at.target === null) return f;
  const text = t('gauge.currentTarget', {
    value: f.current.text,
    target: formatField(target, plainFormat(formatOf(spec.fieldFormat, focus.key, o.unit))),
  });
  return { ...f, current: { ...f.current, text } };
}

/** The gauge plan of `r` (T22-032): `gaugeOptions`, the stat's tiles, the scale and the bands. */
export function gaugePlan(r: NonString, o: PlanInput): GaugePlan {
  const g = gaugeOptions(o.options);
  return planOf(r, o, { ...g, target: null }, (base) => ({
    ...base,
    kind: 'gauge',
    bands: g.bands,
  }));
}

/**
 * The bullet plan of `r` (T22-033): `bulletOptions`, the stat's tiles, the scale with the target,
 * the ranges and each tile's `vs target`.
 */
export function bulletPlan(r: NonString, o: PlanInput): BulletPlan {
  const b = bulletOptions(o.options);
  return planOf(r, o, b, (base) => ({
    ...base,
    kind: 'bullet',
    orientation: b.orientation,
    target: b.target,
  }));
}
