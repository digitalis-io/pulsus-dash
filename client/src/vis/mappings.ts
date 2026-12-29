/**
 * Value mappings (VIZ-141; T28-005; board spec v43): which one a number takes. A table's texts are
 * `table/textMappings.ts`'s; what comes of a mapping is `mappedLooks.ts`'s, which loads with the charts. Pure.
 *
 * The number is compared as it is, after the panel's reducer and rate, never its rounded text. A value that is
 * missing, not a number or infinite is never matched, as on a state timeline (T21-011): it isn't healthy because a
 * range is open.
 */
import type { FieldMapping } from '../engine/api';

/** Whether a finite `v` is what a `value` or a `range` says; a text and a pattern take no number. */
function takes({ kind, value, gt, gte, lt, lte }: FieldMapping['match'], v: number): boolean {
  return kind === 'range'
    ? !(v <= (gt ?? -Infinity) || v < (gte ?? v) || v >= (lt ?? Infinity) || v > (lte ?? v))
    : kind === 'value' && v === value;
}

/** The first of `m` that takes `v`; null for none. */
export function mappingOf(
  v: number | null,
  m: readonly FieldMapping[] | undefined,
): FieldMapping | null {
  if (m === undefined || v === null || !Number.isFinite(v)) return null;
  return m.find((x) => takes(x.match, v)) ?? null;
}
