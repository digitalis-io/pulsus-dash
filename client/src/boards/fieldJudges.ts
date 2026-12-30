/**
 * What judges the fields that a card, a column or the panel's mappings are about (#422; T28-003, T28 §4.2): the
 * thresholds in force, what percents are of there, and the change between values and percents. Pure.
 */
import type { DataPanelSpec, FieldConfig, FieldProps } from '../api/types';
import type { ValueRange } from '../engine/api';
import { fieldsKindOf, resolveFields, type FieldInfo, type ResolvedField } from '../vis/fields';
import { percentAt, percentOf, stepsInForce, type Thresholds } from '../vis/thresholds';
import { UNSEEN } from './mappingNotes';

type Vis = DataPanelSpec['vis'];

const distinct = <T>(all: readonly T[]): readonly T[] => [
  ...new Map(all.map((x) => [JSON.stringify(x), x])).values(),
];

/**
 * The number fields among `fields`, by every override about them, and whether each one's query was rated. Of none that
 * is there: one that has what `set`, of the override that waits for it, says.
 */
function numbersOf(
  vis: Vis,
  fields: readonly FieldInfo[],
  set: FieldProps,
): readonly { readonly field: ResolvedField; readonly rate: boolean }[] {
  const { fields: stored, ...rest } = vis;
  const some = fields.length === 0 ? [UNSEEN] : fields.filter((f) => f.type === 'number');
  const waits: FieldConfig = { overrides: [{ match: { by: 'type', type: 'number' }, set }] };
  const cfg = fields.length === 0 ? waits : stored;
  const all = resolveFields(
    cfg === undefined ? rest : { ...rest, fields: cfg },
    fieldsKindOf(vis.kind),
    some,
  );
  return all.map((field, i) => ({ field, rate: some[i]?.source.rateApplied === true }));
}

/** The thresholds in force for the numbers of `fields`, as values and each once. A line judges nothing. */
export const judgesOf = (
  vis: Vis,
  fields: readonly FieldInfo[],
  set: FieldProps = {},
): readonly Thresholds[] =>
  vis.kind === 'line'
    ? []
    : distinct(
        numbersOf(vis, fields, set).flatMap((x) => stepsInForce(vis, x.field, x.rate) ?? []),
      );

/** Those for the panel's own mappings: of its fields that have no list of their own, and of any that may come. */
export function judgesOfAll(vis: Vis, fields: readonly FieldInfo[]): readonly Thresholds[] {
  const lists = vis.fields?.overrides?.map((o) => o.set.mappings) ?? [];
  const resolved = resolveFields(vis, fieldsKindOf(vis.kind), fields);
  const mine = fields.filter(
    (_f, i) => resolved[i]?.matchedBy.every((k) => lists[k] === undefined) === true,
  );
  return distinct([...judgesOf(vis, []), ...(mine.length === 0 ? [] : judgesOf(vis, mine))]);
}

/** What percents are of: limits, or why there are none (`percentOf`). */
export type PercentRange = ReturnType<typeof percentOf>;

/** What percents are of on the panel, or for the numbers of `fields`: of several, one without limits first. */
export function percentRange(
  vis: Vis,
  fields: readonly FieldInfo[] | null,
  set: FieldProps = {},
): PercentRange {
  if (fields === null) return percentOf(vis);
  const all = numbersOf(vis, fields, set).map((x) => percentOf(vis, x.field, x.rate));
  return all.find((x) => typeof x === 'string') ?? all[0] ?? 'limits';
}

/**
 * The percent of `min` to `max` whose value is `v`, with as few digits as it takes: with fewer its value would be a
 * little past the one that was typed, and that one would look healthy. Null where none is: `percentAt` gives 15 digits,
 * and an imported "red below 275" is 274.99999999999994.
 */
function percentFor(v: number, { min, max }: ValueRange): number | null {
  // A number that is being typed.
  if (Number.isNaN(v)) return v;
  const p = ((v - min) / (max - min)) * 100;
  for (let digits = 12; digits <= 17; digits++) {
    const short = Number(p.toPrecision(digits));
    if (percentAt(short, min, max) === v) return short;
  }
  return null;
}

/** The value of the first step of `t`, in values, that no percent of `of` says; null where each has one. */
export const unsayable = (t: Thresholds, of: PercentRange): number | null =>
  typeof of === 'string' || t.mode === 'percent'
    ? null
    : (t.steps.find((s) => percentFor(s.value, of) === null)?.value ?? null);

/**
 * `t` in percent, or in values, with its numbers converted where the limits are known; else as they are. `t` itself
 * where one of its steps would move (`unsayable`).
 */
export function inMode(t: Thresholds, percent: boolean, of: PercentRange): Thresholds {
  const { direction, steps } = t;
  const mode = percent ? ({ mode: 'percent' } as const) : {};
  if (typeof of === 'string' || percent === (t.mode === 'percent'))
    return { direction, ...mode, steps };
  if (percent && unsayable(t, of) !== null) return t;
  const to = (v: number): number =>
    percent ? (percentFor(v, of) ?? v) : percentAt(v, of.min, of.max);
  return { direction, ...mode, steps: steps.map((s) => ({ ...s, value: to(s.value) })) };
}
