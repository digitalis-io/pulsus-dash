/**
 * A line panel's field configuration in its per-run plan (#421; T28-001, T28-003, T28-006,
 * T27-006, ADR-0071): the fields of the panel's input (`lineFieldInfos` of the held span when the
 * line is store-backed, else of the result) resolved once per input, its sources and its JSON
 * inputs (`lineFields`). The display names rename the series of every surface (`renamed`, applied
 * before the frame is planned); the spec carries the formats that differ from the panel's
 * (`fieldFormat`), the side of each series off the left axis (`seriesStyle`), a plain right axis
 * when a field is on it and none is stored, each axis's unit (its first visible field's), the
 * least min and the greatest max of the fields on its scale (a hidden field is on the left one)
 * where `vis.axes` stores none, and a hidden left band when no left field is visible
 * (`withFields`). A side whose visible fields span two unit dimensions sets `unitsNote`.
 *
 * Auto-configuration (T27-006, §4.1a of #421): a field an override placed keeps its side; with no
 * field placed right (a stored right axis gives that side its scale, limits and label only, #565), the visible left fields' unit dimensions in field
 * order: the first stays left, the second's unplaced fields go right, a third and later stay left. In a
 * percent stack those pile up on their own, as plain lines (`strayOf`).
 *
 * An override's `style` (#565) becomes the series' `own` style, resolved here once over what the series
 * is drawn with otherwise (`resolveOwn`). The sides are first those of the units alone, so a style
 * never puts two units into one stack nor moves another series; then a series whose style takes it out
 * of the panel's percent stack, or into one of its own, goes to the right axis when that is free
 * (`sidesOf`). Each axis's unit is written with it, percent included, so the renderers take the units
 * as they are.
 *
 * A colour of its own (T28-004) goes on the series' entry, never into the data: a change of it uploads no samples. A configuration of colours
 * and value mappings (T28-005) alone writes those and nothing else (`applyLooks`).
 *
 * Without a configuration (`vis.fields` absent, `{}` or no overrides) nothing changes: the inputs
 * are returned as they are.
 */
import type { DataPanelSpec, VisOptions } from '../api/types';
import type { AxisSpec, FieldFormat, SeriesStyle, VisSpec } from '../engine/api';
import type { ExploreResult } from '../vis/autovis';
import {
  fieldFormatOf,
  fieldsActive,
  lineFieldInfos,
  looksOnly,
  resolveFields,
  tileFieldInfos,
  unitDimension,
  type FieldInfo,
  type FieldSources,
  type ResolvedField,
} from '../vis/fields';
import type { Unit } from '../i18n/format';
import {
  DEFAULT_STACK_GROUP,
  implicitNulls,
  plainOptions,
  resolveOwn,
  ZERO_NULLS,
} from '../vis/style';
import { isPlainFormat } from '../vis/tileFields';
import type { PanelView } from './panelRun';

type FrameView = Extract<PanelView, { kind: 'frame' }>;
type LineSpec = Extract<VisSpec, { kind: 'line' }>;
type Side = 'left' | 'right' | 'hidden';

/** The default sources of a one-query panel: every field of ref A with the planner's rate. */
const UNRATED: FieldSources = { all: { ref: 'A', rateApplied: false } };
const RATED: FieldSources = { all: { ref: 'A', rateApplied: true } };

/** A panel outcome's sources (`PanelOutcome.sources`), else the one-query default. */
export function defaultSources(rateApplied: boolean): FieldSources {
  return rateApplied ? RATED : UNRATED;
}

type Limits = Pick<ResolvedField, 'min' | 'max'>;

/** What a line's field configuration does to its view (see the module comment). */
interface LineFields {
  readonly resolved: readonly ResolvedField[];
  /** Series key → display name, where it differs from the shown name. */
  readonly names: ReadonlyMap<string, string>;
  /** Each field's side. */
  readonly sides: readonly Side[];
  /** Each field's: drawn in a percent stack beside own styles (`percentOf`). */
  readonly percent: readonly boolean[];
  /** Each field's: its own style takes it out of the panel's percent stack, or into one. */
  readonly apart: readonly boolean[];
  /** Each field's percent stack of its own beside one of another unit (`strayOf`); null: as its style says. */
  readonly stray: readonly (string | null)[];
  /** Each field's limits for its axis (`limitsOf`). */
  readonly limits: readonly Limits[];
  readonly unitsNote: boolean;
  /** Renamed results by their input (the result, the held span, the visible slice). */
  readonly renamedOf: WeakMap<ExploreResult, ExploreResult>;
}

/** By input result, then by sources object, then by the JSON of the other inputs. */
const cache = new WeakMap<ExploreResult, WeakMap<FieldSources, Map<string, LineFields>>>();
/** A renamed result → the input it was renamed from (`withFields` resolves the input's fields). */
const originOf = new WeakMap<ExploreResult, ExploreResult>();

const PERCENT: Unit = { kind: 'percent' };
const sameUnit = (a: Unit, b: Unit): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether each field is drawn in a percent stack, once an override styles a series (#565, T27-006).
 * None without an own style, where the one style of the panel decides for both axes.
 */
function percentOf(
  resolved: readonly ResolvedField[],
  options: VisOptions | undefined,
  styled = resolved.some((f) => f.style !== null),
): boolean[] {
  return resolved.map((f) => styled && (f.style?.stack ?? options?.stack) === 'percent');
}

/**
 * The group of each field whose percent stack begins with another unit (T27-006, #883): shares are of
 * one unit, so a third one on an axis piles up on its own, a stack of the same name and its unit.
 */
function strayOf(
  resolved: readonly ResolvedField[],
  options: VisOptions | undefined,
  sides: readonly Side[],
  dimension: readonly string[],
): (string | null)[] {
  const first = new Map<string, string>();
  return resolved.map((f, i) => {
    if ((f.style?.stack ?? options?.stack) !== 'percent') return null;
    const group = f.style?.stackGroup ?? options?.stackGroup ?? DEFAULT_STACK_GROUP;
    const id = `${sides[i] === 'right' ? 'right' : 'left'} ${group}`;
    const d = dimension[i] ?? '';
    const begins = first.get(id);
    if (begins === undefined) first.set(id, d);
    return begins === undefined || begins === d ? null : `${group} · ${d.replace(/^\w+:/, '')}`;
  });
}

/** Whether the fields are drawn on both axes. */
const isSplit = (sides: readonly Side[]): boolean =>
  sides.includes('right') && sides.some((s) => s !== 'right');

/**
 * Each field's side (§4.1a), whether a side mixes unit dimensions, and the fields apart from the
 * panel's stack: shares of 100 % beside values, or values beside shares (T27-006). Those move, the
 * others stay with their look, whatever the order; with series on the right already they stay too.
 */
function sidesOf(
  resolved: readonly ResolvedField[],
  options: VisOptions | undefined,
): Omit<LineFields, 'resolved' | 'names' | 'limits' | 'renamedOf'> {
  const byStyle = percentOf(resolved, options);
  const apart = resolved.map(
    (f, i) => f.style !== null && byStyle[i] !== (options?.stack === 'percent'),
  );
  const dimension = resolved.map((f) => unitDimension(f.unit));
  const sides: Side[] = resolved.map((f) => (f.placementSet ? f.axisPlacement : 'left'));
  const explicitRight = resolved.some((f) => f.placementSet && f.axisPlacement === 'right');
  if (!explicitRight) {
    const dims: string[] = [];
    dimension.forEach((d, i) => {
      if (sides[i] === 'left' && !dims.includes(d)) dims.push(d);
    });
    const second = dims[1];
    if (second !== undefined) {
      resolved.forEach((f, i) => {
        if (!f.placementSet && dimension[i] === second) sides[i] = 'right';
      });
    }
    if (!sides.includes('right') && sides.some((x, i) => x === 'left' && apart[i] !== true)) {
      const first = resolved.findIndex((f, i) => apart[i] === true && !f.placementSet);
      resolved.forEach((f, i) => {
        if (first >= 0 && !f.placementSet && apart[i] && dimension[i] === dimension[first]) {
          sides[i] = 'right';
        }
      });
    }
  }
  const stray = strayOf(resolved, options, sides, dimension);
  // A stack of its own is a style of its own: each axis's unit is then written.
  const percent = stray.some((g) => g !== null) ? percentOf(resolved, options, true) : byStyle;
  const mixed = (side: Side): boolean =>
    new Set(dimension.flatMap((d, i) => (sides[i] === side ? [`${String(percent[i])} ${d}`] : [])))
      .size > 1;
  return { sides, percent, apart, stray, unitsNote: mixed('left') || mixed('right') };
}

/**
 * What each field asks of its axis's scale. The limits of all series (`defaults`) are in the unit the
 * panel draws in: a field apart from its stack, shares beside values of another unit or the other way,
 * has its own alone (T27-006).
 */
function limitsOf(
  panelVis: DataPanelSpec['vis'],
  infos: readonly FieldInfo[],
  resolved: readonly ResolvedField[],
  apart: readonly boolean[],
): readonly Limits[] {
  const { min, max, ...defaults } = panelVis.fields?.defaults ?? {};
  if (!apart.includes(true) || (min === undefined && max === undefined)) return resolved;
  const own = resolveFields(
    { ...panelVis, fields: { ...panelVis.fields, defaults } },
    'line',
    infos,
  );
  const share = unitDimension(PERCENT);
  return resolved.map((f, i) =>
    apart[i] === true && unitDimension(f.unit) !== share ? (own[i] ?? f) : f,
  );
}

/**
 * Whether each field of a line panel is drawn as a plain line, on the right beside left ones (T27-010)
 * or in a percent stack apart (`strayOf`): what an own style starts from there.
 */
export function lineSides(
  panelVis: DataPanelSpec['vis'],
  resolved: readonly ResolvedField[],
): readonly boolean[] {
  const { sides, stray } = sidesOf(resolved, panelVis.options);
  const split = isSplit(sides);
  return sides.map((s, i) => (split && s === 'right') || (stray[i] ?? null) !== null);
}

/**
 * Whether the series `key` of a line's `input` is drawn on the right axis's scale; none is without a
 * configuration that sets more than looks (a hidden one is on the left scale).
 */
export function onRight(
  panelVis: DataPanelSpec['vis'],
  input: ExploreResult,
  sources: FieldSources,
): (key: string) => boolean {
  const lf = looksOnly(panelVis.fields) ? null : lineFields(panelVis, input, sources);
  const keys = new Set(lf?.resolved.flatMap((f, i) => (lf.sides[i] === 'right' ? [f.key] : [])));
  return (key) => keys.has(key);
}

/** The fields of `input` under `panelVis` and `sources`, cached; null without a configuration. */
function lineFields(
  panelVis: DataPanelSpec['vis'],
  input: ExploreResult,
  sources: FieldSources,
): LineFields | null {
  if (!fieldsActive(panelVis.fields) || input.kind === 'string') return null;
  let bySources = cache.get(input);
  if (bySources === undefined) {
    bySources = new WeakMap();
    cache.set(input, bySources);
  }
  let byKey = bySources.get(sources);
  if (byKey === undefined) {
    byKey = new Map();
    bySources.set(sources, byKey);
  }
  const legendFormat = panelVis.legendFormat ?? null;
  const { stack = null, stackGroup = null } = panelVis.options ?? {};
  const k = JSON.stringify([
    panelVis.fields,
    panelVis.unit ?? null,
    legendFormat,
    stack,
    stackGroup,
  ]);
  let lf = byKey.get(k);
  if (lf === undefined) {
    const infos = lineFieldInfos(input, legendFormat, sources);
    const resolved = resolveFields(panelVis, 'line', infos);
    const names = new Map<string, string>();
    resolved.forEach((f, i) => {
      if (f.displayName !== infos[i]?.shownName) names.set(f.key, f.displayName);
    });
    const sided = sidesOf(resolved, panelVis.options);
    lf = {
      resolved,
      names,
      ...sided,
      limits: limitsOf(panelVis, infos, resolved, sided.apart),
      renamedOf: new WeakMap(),
    };
    byKey.set(k, lf);
  }
  return lf;
}

/** `x` with its series named by `lf`'s display names (cached; `x` itself when none applies). */
function renameWith(lf: LineFields, x: ExploreResult): ExploreResult {
  if (lf.names.size === 0 || x.kind !== 'series') return x;
  let r = lf.renamedOf.get(x);
  if (r === undefined) {
    r = {
      ...x,
      series: x.series.map((s) => {
        const name = lf.names.get(s.key);
        return name === undefined ? s : { ...s, name };
      }),
    };
    lf.renamedOf.set(x, r);
    originOf.set(r, originOf.get(x) ?? x);
  }
  return r;
}

/**
 * The line's input with the display names of its fields (the plan is made from it), and a renamer
 * of the other results of the same run (the store-backed visible slice); `input` and the identity
 * without a configuration.
 */
export function renamedInput(
  panelVis: DataPanelSpec['vis'],
  input: ExploreResult,
  sources: FieldSources,
): { readonly input: ExploreResult; readonly rename: (x: ExploreResult) => ExploreResult } {
  const lf = lineFields(panelVis, input, sources);
  if (lf === null) return { input, rename: (x) => x };
  return { input: renameWith(lf, input), rename: (x) => renameWith(lf, x) };
}

/** A plain axis on `side` (the seam's defaults, as `axisSpecs` writes a stored one). */
const plainAxis = (side: 'left' | 'right'): AxisSpec => ({
  side,
  scale: { kind: 'linear' },
  softMin: null,
  softMax: null,
  min: null,
  max: null,
  label: '',
  decimals: null,
});

/** The least and greatest of `vs` (nulls skipped), or null for none. */
function least(vs: readonly (number | null)[]): number | null {
  let out: number | null = null;
  for (const v of vs) if (v !== null && (out === null || v < out)) out = v;
  return out;
}
function greatest(vs: readonly (number | null)[]): number | null {
  let out: number | null = null;
  for (const v of vs) if (v !== null && (out === null || v > out)) out = v;
  return out;
}

/** `spec` with the colours and value mappings of `lf` alone: no side, unit or axis (`looksOnly`). */
function applyLooks(spec: LineSpec, { resolved }: LineFields): LineSpec {
  const formats = resolved.flatMap(({ key, mappings }): [string, FieldFormat][] =>
    mappings === undefined
      ? []
      : [[key, { unit: spec.unit, decimals: null, noValue: null, mappings }]],
  );
  const mapped =
    formats.length === 0 ? spec : { ...spec, fieldFormat: Object.fromEntries(formats) };
  const given = resolved.filter((f) => f.colour !== undefined);
  if (given.length === 0) return mapped;
  const styles: Record<string, SeriesStyle> = { ...spec.seriesStyle };
  for (const { key, colour } of given)
    if (colour !== undefined) styles[key] = { ...styles[key], colour };
  return { ...mapped, seriesStyle: styles };
}

/**
 * `spec` with `lf`'s formats, sides, own styles, axis units and limits (see the module comment);
 * `r` the panel's result.
 */
function applyLine(
  spec: LineSpec,
  lf: LineFields,
  panelVis: DataPanelSpec['vis'],
  r: ExploreResult,
): LineSpec {
  const { resolved, sides, percent, apart, stray } = lf;
  const formats: Record<string, FieldFormat> = {};
  const styles: Record<string, SeriesStyle> = { ...spec.seriesStyle };
  // What an own style starts from: what the series is drawn with otherwise (T28-001).
  const split = isSplit(sides);
  const nulls = implicitNulls(r) === 'zero' ? ZERO_NULLS : null;
  resolved.forEach((f, i) => {
    const format = fieldFormatOf(f);
    if (!isPlainFormat(format, spec.unit)) formats[f.key] = format;
    const side = sides[i] ?? 'left';
    if (side !== 'left') styles[f.key] = { ...styles[f.key], axis: side };
    const group = stray[i] ?? null;
    if (f.style !== null || group !== null) {
      const { options } = panelVis;
      const base = group !== null || (split && side === 'right') ? plainOptions(options) : options;
      const set = group === null ? f.style : { ...f.style, stackGroup: group };
      styles[f.key] = { ...styles[f.key], own: resolveOwn(base, set ?? {}, nulls) };
    }
    if (f.colour !== undefined) styles[f.key] = { ...styles[f.key], colour: f.colour };
  });
  let axes: AxisSpec[] = [...(spec.axes ?? [])];
  const touch = (side: 'left' | 'right', change: (a: AxisSpec) => AxisSpec): void => {
    const at = axes.findIndex((a) => a.side === side);
    if (at < 0)
      axes =
        side === 'left' ? [change(plainAxis(side)), ...axes] : [...axes, change(plainAxis(side))];
    else axes = axes.map((a, k) => (k === at ? change(a) : a));
  };
  if (sides.includes('right') && panelVis.axes?.right === undefined) touch('right', (a) => a);
  for (const side of ['left', 'right'] as const) {
    const onScale = lf.limits.filter((_, i) =>
      side === 'left' ? sides[i] !== 'right' : sides[i] === 'right',
    );
    const visible = resolved.filter((_, i) => sides[i] === side);
    const stored = panelVis.axes?.[side];
    // The axis reads as the series in the panel's own stack do, beside one that had to stay.
    const stays = resolved.findIndex((_, i) => sides[i] === side && apart[i] !== true);
    const first = stays >= 0 ? stays : sides.indexOf(side);
    const unit = percent[first] === true ? PERCENT : resolved[first]?.unit;
    const min = stored?.min === undefined ? least(onScale.map((f) => f.min)) : null;
    const max = stored?.max === undefined ? greatest(onScale.map((f) => f.max)) : null;
    const lo = min ?? stored?.min ?? null;
    const hi = max ?? stored?.max ?? null;
    const limits = lo !== null && hi !== null && lo >= hi ? { min: null, max: null } : { min, max };
    const hideBand = side === 'left' && resolved.length > 0 && visible.length === 0;
    const setUnit = unit !== undefined && !sameUnit(unit, spec.unit);
    if (!setUnit && limits.min === null && limits.max === null && !hideBand) continue;
    if (side === 'right' && !axes.some((a) => a.side === 'right')) continue;
    touch(side, (a) => ({
      ...a,
      ...(setUnit ? { unit } : {}),
      ...(limits.min === null ? {} : { min: limits.min }),
      ...(limits.max === null ? {} : { max: limits.max }),
      ...(hideBand ? { placement: 'hidden' as const } : {}),
    }));
  }
  const hasFormats = Object.keys(formats).length > 0;
  const hasStyles = Object.keys(styles).length > 0;
  return {
    ...spec,
    ...(hasFormats ? { fieldFormat: formats } : {}),
    ...(hasStyles ? { seriesStyle: styles } : {}),
    ...(axes.length === 0 ? {} : { axes }),
  };
}

/**
 * The frame view `v` of a line with its panel's field configuration applied (see the module
 * comment): its spec with the formats, sides, axis units and limits, and `unitsNote`. `v` itself
 * without a configuration or on another kind.
 */
export function withFields(
  v: FrameView,
  panelVis: DataPanelSpec['vis'],
  sources?: FieldSources,
): FrameView {
  if (v.spec.kind !== 'line' || !fieldsActive(panelVis.fields)) return v;
  const shown = v.held ?? v.result;
  const input = originOf.get(shown) ?? shown;
  const lf = lineFields(panelVis, input, sources ?? UNRATED);
  if (lf === null) return v;
  if (looksOnly(panelVis.fields)) return { ...v, spec: applyLooks(v.spec, lf) };
  return {
    ...v,
    spec: applyLine(v.spec, lf, panelVis, v.result),
    ...(lf.unitsNote ? { unitsNote: true as const } : {}),
  };
}

/** The fields of the line `v` as the matchers read them, before any display name of its configuration. */
export function seriesInfosOf(v: FrameView, sources?: FieldSources): readonly FieldInfo[] {
  const shown = v.held ?? v.result;
  const infos = lineFieldInfos(originOf.get(shown) ?? shown, v.legendFormat, sources ?? UNRATED);
  if (v.held === undefined || v.result.kind !== 'series') return infos;
  const inside = new Set(v.result.series.map((s) => s.key));
  return infos.map((f) => (inside.has(f.key) ? f : { ...f, beyond: true }));
}

/**
 * The fields the matchers read in `v`, the view of a panel drawn without its configuration (an
 * override goes by the names before any display name, T28-002): the tiles, bars or slices, every one before
 * the cap, or a line's series (the held span's when store-backed). Null for any other view.
 */
export function fieldInfosOf(v: PanelView, sources?: FieldSources): readonly FieldInfo[] | null {
  const from = sources ?? UNRATED;
  if (v.kind === 'category' || v.kind === 'pie' || v.kind === 'bargauge')
    return tileFieldInfos(v.model.all, from);
  if (v.kind !== 'frame') return null;
  if (v.stat !== undefined) return tileFieldInfos(v.stat.all, from);
  return v.vis === 'line' ? seriesInfosOf(v, from) : null;
}
