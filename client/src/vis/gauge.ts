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
import type { ThresholdLine, Unit, ValueRange } from '../engine/api';
import { t } from '../i18n/t';
import type { State } from '../theme/stateEncoding';
import type { ExploreResult } from './autovis';
import { categoryCoverage, outsideCount, resolveBounds, type Sort } from './reduce';
import { niceMax } from './scale';
import { capTiles, tilesOf } from './stat';
import { deltaText } from './statDelta';
import { stateOf, thresholdLines, type Thresholds } from './thresholds';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;

/** A threshold band on the scale (T22-032, T22-033): `from` to `to`, in its state (`ok` below). */
export interface GaugeBand {
  readonly from: number;
  readonly to: number;
  readonly state: Exclude<State, 'unknown'>;
}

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

/** The parts both kinds' specs share: the scale, the steps and the baseline offset. */
interface GaugeSpecBase {
  readonly title: string;
  readonly unit: Unit;
  readonly scale: ValueRange;
  readonly layout: 'single' | 'grid';
  readonly thresholds?: readonly ThresholdLine[];
  readonly direction?: Thresholds['direction'];
  readonly baselineOffset?: NonNullable<VisOptions['baselineOffset']>;
}

/** A gauge's drawing spec (T22-032): the band ring on or off. */
export interface GaugeModelSpec extends GaugeSpecBase {
  readonly kind: 'gauge';
  readonly bands: boolean;
}

/** A bullet's drawing spec (T22-033): the orientation and the target (null: none). */
export interface BulletModelSpec extends GaugeSpecBase {
  readonly kind: 'bullet';
  readonly orientation: 'horizontal' | 'vertical';
  readonly target: number | null;
}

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
}

export type GaugePlan = GaugePlanOf<GaugeModelSpec>;
export type BulletPlan = GaugePlanOf<BulletModelSpec>;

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
  if (th === null || th.steps.length === 0) return [];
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
 * The band holding `v` (T22-023: drawn at full strength): the first band with from ≤ v < to, the
 * last band for v at or past its end and the first below its start; −1 for NaN or no bands.
 */
export function bandAt(bands: readonly GaugeBand[], v: number): number {
  if (bands.length === 0 || Number.isNaN(v)) return -1;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    if (b !== undefined && v < b.to) return i;
  }
  return bands.length - 1;
}

/**
 * A band's alpha (T22-032, T22-033): an OK band is opaque (its surface token, `surface-3` on a
 * gauge, `surface-2` on a bullet); a state band is 35 % on a gauge (100 % when it holds the value)
 * and 18 % on a bullet (30 % when it holds the value).
 */
export function bandAlpha(kind: 'gauge' | 'bullet', b: GaugeBand, current: boolean): number {
  if (b.state === 'ok') return 1;
  if (kind === 'gauge') return current ? 1 : 0.35;
  return current ? 0.3 : 0.18;
}

/**
 * A bullet tile's `vs target` (T22-033): `▲ 12 % vs target`, `▼ …` or `= 0 % vs target` from
 * (v − target)/|target|; the tone is the tile's state when the miss is on the thresholds' bad side
 * (above: v > target, below: v < target) and the state is not OK, else `secondary`. Null without a
 * target, for a zero target or for a value that is not finite.
 */
export function vsTarget(v: number, target: number | null, th: Thresholds | null): VsTarget | null {
  const delta = deltaText(v, target);
  if (delta === null || target === null) return null;
  const state = stateOf(th, v);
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
function planOf<S extends GaugeModelSpec | BulletModelSpec>(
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
  const all = set.tiles;
  const capped = capTiles(all);
  const drawn = capped.drawn;
  const scale = gaugeScale(
    all.map((x) => x.value),
    { unit: o.unit, min: c.min, max: c.max, target: c.target, thresholds: th },
  );
  const bands = gaugeBands(th, scale);
  const several = all.length > 1;
  const baseline = o.base?.completeness ?? null;
  const coverage = categoryCoverage({
    all,
    capped,
    query: r.completeness,
    baseline,
    outside: outsideCount(drawn, scale),
    duplicates: set.duplicates,
    conflicts: set.conflicts,
  });
  const layout = several ? 'grid' : 'single';
  const steps = th === null || th.steps.length === 0 ? null : th;
  const spec = specOf({
    title: o.title,
    unit: o.unit,
    scale,
    layout,
    ...(steps === null
      ? {}
      : { thresholds: thresholdLines(steps, o.unit), direction: steps.direction }),
    ...(c.baselineOffset === null || o.base === null ? {} : { baselineOffset: c.baselineOffset }),
  });
  return {
    spec,
    bands,
    data: { kind: 'stats', tiles: drawn, coverage },
    tiles: drawn.map((tile) => ({
      tile,
      band: bandAt(bands, tile.value),
      vsTarget: vsTarget(tile.value, c.target, th),
    })),
    all,
    layout,
    notice: c.layout === 'single' && several ? t('stat.grid', { n: all.length }) : null,
    coverage,
    baseline,
  };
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
