/**
 * Value mappings (VIZ-141; T28-005; board spec v43): what one of a field's values shows in place of its number, and
 * in which colour. Numbers only, and no pattern: a table's texts are `table/textMappings.ts`'s. Pure.
 *
 * The number is compared as it is, after the panel's reducer and rate, never its rounded text. A value that is
 * missing, not a number or infinite is never matched, as on a state timeline (T21-011): it isn't healthy because a
 * range is open.
 */
import type { PanelVis } from '../api/types';
import type { FieldMapping } from '../engine/api';
import type { State } from '../theme/stateColours';

/** Whether a finite `v` is what a `value` or a `range` says; a text and a pattern take no number. */
function takes({ kind, value, gt, gte, lt, lte }: FieldMapping['match'], v: number): boolean {
  if (kind === 'value') return v === value;
  if (kind !== 'range') return false;
  return !(v <= (gt ?? -Infinity) || v < (gte ?? v) || v >= (lt ?? Infinity) || v > (lte ?? v));
}

/** The first of `m` that takes `v`; null for none. */
export function mappingOf(
  v: number | null,
  m: readonly FieldMapping[] | undefined,
): FieldMapping | null {
  if (m === undefined || v === null || !Number.isFinite(v)) return null;
  return m.find((x) => takes(x.match, v)) ?? null;
}

/** What a mapping gives a mark: a state, or a series colour and then no state. */
export interface Look {
  readonly state: State | null;
  readonly colourIndex?: number;
}

/**
 * What `m` makes of a value that has the state `byThresholds`; null: nothing, all stays. A state is taken instead of
 * that one, since its author judged this very value. A series colour hides no state that isn't OK, nor one that
 * nobody knows (T22-023).
 */
export function lookOf(m: FieldMapping | null, byThresholds: State | null): Look | null {
  const c = m?.colour;
  if (c === undefined) return null;
  if (c.role === 'state') return { state: c.state ?? 'unknown' };
  if (byThresholds !== null && byThresholds !== 'ok') return null;
  return { state: null, colourIndex: c.index ?? 0 };
}

/** Whether values of the panel can have a state: by its thresholds, or by a mapping of any of its fields. */
export function hasStates({
  thresholds,
  fields,
}: {
  readonly thresholds?: unknown;
  readonly fields?: PanelVis['fields'];
}): boolean {
  const sets = [fields?.defaults, ...(fields?.overrides ?? []).map((o) => o.set)];
  return (
    thresholds !== undefined ||
    sets.some((s) => s?.mappings?.some((m) => m.colour?.role === 'state') === true)
  );
}
