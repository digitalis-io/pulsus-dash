/**
 * The field settings of the kinds that draw one mark per field (#565 part C; T28-001, T28-003, T28-006):
 * a gauge's and a bullet's tiles, a bar gauge's and a bar chart's bars, a pie's slices. `markFields`
 * resolves them before any display name; `ownScales` gives the marks that leave the shared scale their
 * own (T22-028, T22-032, T22-033). Pure, the main thread.
 *
 * A mark has a scale of its own when an override sets its min or max, or gives it a unit of another
 * dimension than the panel's. What the panel sets for its values (thresholds, target, min and max) is in
 * the panel's unit: it applies to a mark of that dimension, and to every mark on a panel without a unit
 * (`appliesTo`). The unit of the panel is compared at the rate of the mark's own query (T22-017), so a
 * query that is not rated changes nothing by itself. Each mark is judged by the thresholds in force for its field
 * (`stepsInForce`): with thresholds of its own alone it stays on the shared scale, or its length would lie.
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
  type FieldSources,
  type FieldsKind,
  type ResolvedField,
} from './fields';
import { mappingOf } from './mappings';
import { lookOf } from './mappedLooks';
import {
  hasThresholds,
  stateOf,
  stepsInForce,
  thresholdLines,
  type Thresholds,
} from './thresholds';
import { appliesTo, panelUnits, unitDimension } from './units';

/** The panel whose fields a plan resolves, and where each came from; absent: no settings. */
export interface PlanFields {
  readonly vis: PanelVis;
  readonly sources: FieldSources;
}

interface Markable {
  readonly colourIndex?: number;
  readonly byValue?: true;
  readonly key: string;
  readonly labels: Labels;
  readonly name: string;
}

export interface MarkFields {
  readonly kind: FieldsKind;
  readonly byKey: ReadonlyMap<string, ResolvedField>;
  /** The formats that differ from `unit` at three digits; undefined when none does. */
  readonly formats: FieldFormats | undefined;
  /** The thresholds in force for the field of `key`, as values (T28-003); null: none. */
  readonly steps: (key: string) => Thresholds | null;
  /** `m` under its display name and in its own colour (T28-004). */
  readonly shown: <M extends Markable>(m: M) => M;
}

/** `m` with the display name and the colour of `f`; `m` itself when neither differs. */
export function shownAs<M extends Markable>(m: M, f: ResolvedField): M {
  if (f.byValue === true) return { ...m, name: f.displayName, byValue: true };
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
    steps: (key) => stepsInForce(vis, byKey.get(key), sourceOf(sources, key).rateApplied),
    formats: Object.keys(formats).length === 0 ? undefined : formats,
    shown: (m) => {
      const f = byKey.get(m.key);
      return f === undefined ? m : shownAs(m, f);
    },
  };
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
 * What the marks have of their own beside the shared scale, by key; undefined when there is none. `panel` is what the
 * panel sets, `scaleOf` the kind's rule and `rangesOf` its bands. A mark with a unit or limits of its own is on a scale
 * of its own; the others make the shared one, `shared`. A mark is unjudged (`judged` false) when thresholds are set for
 * it and none is in force, or when the panel has only a target and it does not apply to it.
 */
export function ownScales(
  marks: readonly { readonly key: string; readonly value: number }[],
  f: MarkFields | null,
  fields: PlanFields | undefined,
  panel: Omit<ScaleInput, 'values' | 'unit'>,
  scaleOf: (i: ScaleInput) => ValueRange,
  rangesOf: (th: Thresholds | null, scale: ValueRange) => TileScales[string]['ranges'],
  sharedOf: (values: readonly number[]) => ValueRange,
): { readonly shared: ValueRange; readonly scales: TileScales | undefined } {
  const all = (xs: typeof marks): ValueRange => sharedOf(xs.map((m) => m.value));
  if (f === null || fields === undefined) return { shared: all(marks), scales: undefined };
  const { vis, sources } = fields;
  const overrides = vis.fields?.overrides ?? [];
  const out: Record<string, TileScales[string]> = {};
  const together: (typeof marks)[number][] = [];
  const later: (() => void)[] = [];
  let shared: ValueRange = { min: 0, max: 0 };
  for (const m of marks) {
    const r = f.byKey.get(m.key);
    const bounded =
      r?.matchedBy.some((i) => {
        const set = overrides[i]?.set;
        return set?.min !== undefined || set?.max !== undefined;
      }) === true;
    const rate = sourceOf(sources, m.key).rateApplied;
    const base = panelUnits(vis, 'gauge', rate).value;
    const same = r === undefined || unitDimension(base) === unitDimension(r.unit);
    const apart = bounded || !same;
    if (!apart) together.push(m);
    if (r === undefined || (!apart && r.thresholds === undefined)) continue;
    const applies = appliesTo(vis.unit, r.unit, rate);
    const thresholds = f.steps(m.key);
    const aimed = applies && panel.target !== null;
    const asked = hasThresholds(vis, r);
    const judged = asked ? thresholds !== null : panel.target === null || aimed;
    // Its own, or the panel's percents of its own limits; the panel's as values are the spec's. Where none is in
    // force, none is drawn.
    const steps =
      !judged || JSON.stringify(thresholds) === JSON.stringify(panel.thresholds)
        ? {}
        : thresholds === null
          ? { thresholds: [] }
          : { thresholds: thresholdLines(thresholds, r.unit), direction: thresholds.direction };
    const add = (): void => {
      const scale = apart
        ? scaleOf({
            values: [m.value],
            unit: r.unit,
            min: r.min ?? (applies ? panel.min : undefined),
            max: r.max ?? (applies ? panel.max : undefined),
            target: applies ? panel.target : null,
            thresholds,
          })
        : shared;
      out[m.key] = {
        scale,
        ranges: rangesOf(thresholds, scale),
        judged,
        ...steps,
        ...(panel.target === null || aimed ? {} : { noTarget: true }),
        // Percents that are about it, not the panel's in another unit: those are of no concern to it, as values are.
        ...(asked && !judged && (applies || r.thresholds !== undefined)
          ? { noThresholds: true }
          : {}),
      };
    };
    later.push(add);
  }
  shared = all(together);
  for (const add of later) add();
  return { shared, scales: Object.keys(out).length === 0 ? undefined : out };
}

/** `marks`, each with the state that the thresholds in force for its field give its value. */
export function judgedMarks<M extends Pick<Mark, 'key' | 'value' | 'state'>>(
  marks: readonly M[],
  f: Pick<MarkFields, 'steps'>,
): M[] {
  return marks.map((m) => {
    const state = stateOf(f.steps(m.key), m.value);
    return state === m.state ? m : { ...m, state };
  });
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
