/**
 * The field settings of the kinds that draw one mark per field (#565 part C; T28-001, T28-003, T28-006):
 * a gauge's and a bullet's tiles, a bar gauge's and a bar chart's bars, a pie's slices. `markFields`
 * resolves them before any display name; `ownScales` gives the marks that leave the shared scale their
 * own (T22-028, T22-032, T22-033). Pure, the main thread.
 *
 * A mark has a scale of its own when an override sets its min or max, or gives it a unit of another
 * dimension than the panel's. What the panel sets for its values (thresholds, target, min and max) is in
 * the panel's unit: it applies to a mark of that dimension, and to every mark on a panel without a unit
 * (`panelApplies`). The unit of the panel is compared at the rate of the mark's own query (T22-017), so a
 * query that is not rated changes nothing by itself.
 */
import type { PanelVis } from '../api/types';
import type { Labels, Mark, StatTile } from '../data/frames';
import type { FieldFormat, FieldFormats, TileScales, Unit, ValueRange } from '../engine/api';
import {
  fieldFormatOf,
  fieldsActive,
  fieldsKindOf,
  looksOnly,
  resolveFields,
  sourceOf,
  tileFieldInfos,
  unitDimension,
  type FieldSources,
  type FieldsKind,
  type ResolvedField,
} from './fields';
import { mappingOf } from './mappings';
import { lookOf } from './mappedLooks';
import type { Thresholds } from './thresholds';
import { panelUnits, rated, unitOf, type PanelUnit } from './units';

/** The panel whose fields a plan resolves, and where each came from; absent: no settings. */
export interface PlanFields {
  readonly vis: PanelVis;
  readonly sources: FieldSources;
}

interface Markable {
  readonly colourIndex?: number;
  readonly key: string;
  readonly labels: Labels;
  readonly name: string;
}

export interface MarkFields {
  readonly kind: FieldsKind;
  readonly byKey: ReadonlyMap<string, ResolvedField>;
  /** The formats that differ from `unit` at three digits; undefined when none does. */
  readonly formats: FieldFormats | undefined;
  /** `m` under its display name and in its own colour (T28-004). */
  readonly shown: <M extends Markable>(m: M) => M;
}

/** `m` with the display name and the colour of `f`; `m` itself when neither differs. */
export function shownAs<M extends Markable>(m: M, f: ResolvedField): M {
  if (f.colour === undefined) return f.displayName === m.name ? m : { ...m, name: f.displayName };
  return { ...m, name: f.displayName, colourIndex: f.colour };
}

/** Whether `f` is the default format: `unit`, three digits, the surface's own no-value text and no mapping. */
export function isPlainFormat(f: FieldFormat, unit: Unit): boolean {
  return (
    f.decimals === null &&
    f.noValue === null &&
    f.mappings === undefined &&
    JSON.stringify(f.unit) === JSON.stringify(unit)
  );
}

/**
 * The format of a field of `vis` where it differs from `unit` at three digits, else null. Colours and mappings alone
 * change no unit: the panel's stands beside the mapped texts (ADR-0094).
 */
export function formatter(vis: PanelVis, unit: Unit): (f: ResolvedField) => FieldFormat | null {
  const looks = looksOnly(vis.fields);
  return (f) => {
    const own = fieldFormatOf(f);
    const format = looks ? { ...own, unit } : own;
    return isPlainFormat(format, unit) ? null : format;
  };
}

/**
 * `marks` with the states and colours that their fields' value mappings give them (T28-005); one without any as it
 * is. After every colour is settled and before what goes by the state, the order by the worst and the cap, so that a
 * mapped colour moves no other mark's and a mapped problem is kept. A gauge and a bullet have no colour but a state's;
 * a stat's tiles settle theirs in the drawing, so a mapped one is a member of its own (`StatTile.mappedColour`).
 */
export function mappedMarks<M extends Mark>(
  marks: readonly M[],
  fields: Pick<MarkFields, 'byKey' | 'kind'> | null,
): M[] {
  return marks.map((m): M => {
    const mapping = mappingOf(m.value, fields?.byKey.get(m.key)?.mappings);
    const look = lookOf(mapping, m.state);
    if (look === null) return m;
    const { state, colourIndex } = look;
    if (colourIndex === undefined) return { ...m, state, mapped: true };
    if (fields?.kind === 'tiles') return m;
    const colour: Partial<StatTile> =
      fields?.kind === 'stat' ? { mappedColour: colourIndex } : { colourIndex };
    return { ...m, state, mapped: true, ...colour };
  });
}

/** The fields of `marks`, which have the names the matchers read; null without settings. */
export function markFields(
  marks: readonly Markable[],
  fields: PlanFields | undefined,
  unit: Unit,
): MarkFields | null {
  if (fields === undefined || !fieldsActive(fields.vis.fields)) return null;
  const { vis, sources } = fields;
  const byKey = new Map<string, ResolvedField>();
  const formats: Record<string, FieldFormat> = {};
  const kind = fieldsKindOf(vis.kind);
  const formatIn = formatter(vis, unit);
  for (const f of resolveFields(vis, kind, tileFieldInfos(marks, sources))) {
    byKey.set(f.key, f);
    const format = formatIn(f);
    if (format !== null) formats[f.key] = format;
  }
  return {
    kind,
    byKey,
    formats: Object.keys(formats).length === 0 ? undefined : formats,
    shown: (m) => {
      const f = byKey.get(m.key);
      return f === undefined ? m : shownAs(m, f);
    },
  };
}

/** Whether a panel has a unit of its own: none, `none` and `count` are plain numbers. */
const hasUnit = (panel: PanelUnit | undefined): panel is PanelUnit =>
  panel !== undefined && unitDimension(unitOf(panel)) !== 'number';

/**
 * Whether what a panel of unit `panel` sets for its values is about a value in `own`, of a query that was
 * rated (`rate`, T22-017) or not.
 */
export function panelApplies(panel: PanelUnit | undefined, own: PanelUnit, rate = false): boolean {
  const d = (u: PanelUnit): string => unitDimension(rate ? rated(unitOf(u)) : unitOf(u));
  return !hasUnit(panel) || d(panel) === d(own);
}

/** What a scale is made of: the values on it and the limits, target and thresholds that apply. */
export interface ScaleInput {
  readonly values: readonly number[];
  readonly unit: Unit;
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly target: number | null;
  readonly thresholds: Thresholds | null;
}

/**
 * The marks on a scale of their own, by key; undefined when there is none. `panel` is what the panel
 * sets, `scaleOf` the kind's rule and `rangesOf` its bands. A mark is unjudged (`judged` false) only when
 * the panel has thresholds or a target and they do not apply to it.
 */
export function ownScales(
  marks: readonly { readonly key: string; readonly value: number }[],
  f: MarkFields | null,
  fields: PlanFields | undefined,
  panel: Omit<ScaleInput, 'values' | 'unit'>,
  scaleOf: (i: ScaleInput) => ValueRange,
  rangesOf: (th: Thresholds | null, scale: ValueRange) => TileScales[string]['ranges'],
): TileScales | undefined {
  if (f === null || fields === undefined) return undefined;
  const { vis, sources } = fields;
  const overrides = vis.fields?.overrides ?? [];
  const judges = panel.target !== null || (panel.thresholds?.steps.length ?? 0) > 0;
  const out: Record<string, TileScales[string]> = {};
  for (const m of marks) {
    const r = f.byKey.get(m.key);
    if (r === undefined) continue;
    const bounded = r.matchedBy.some((i) => {
      const set = overrides[i]?.set;
      return set?.min !== undefined || set?.max !== undefined;
    });
    const rate = sourceOf(sources, m.key).rateApplied;
    const base = panelUnits(vis, 'gauge', rate).value;
    const same = unitDimension(base) === unitDimension(r.unit);
    if (!bounded && same) continue;
    const applies = !hasUnit(vis.unit) || same;
    const thresholds = applies ? panel.thresholds : null;
    const scale = scaleOf({
      values: [m.value],
      unit: r.unit,
      min: r.min ?? (applies ? panel.min : undefined),
      max: r.max ?? (applies ? panel.max : undefined),
      target: applies ? panel.target : null,
      thresholds,
    });
    out[m.key] = { scale, ranges: rangesOf(thresholds, scale), judged: applies || !judges };
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** `marks` without the state of each one that the panel's thresholds do not judge. */
export function judgedOnly<M extends { readonly key: string; readonly state: unknown }>(
  marks: readonly M[],
  scales: TileScales | undefined,
): M[] {
  return marks.map((m) => (scales?.[m.key]?.judged === false ? { ...m, state: null } : m));
}

/** The drawn finite values outside the scale of each. */
export function outsideOwn(
  drawn: readonly { readonly key: string; readonly value: number }[],
  shared: ValueRange,
  scales: TileScales | undefined,
): number {
  return drawn.filter((m) => {
    const s = scales?.[m.key]?.scale ?? shared;
    return Number.isFinite(m.value) && (m.value < s.min || m.value > s.max);
  }).length;
}
