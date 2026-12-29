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
function takes(m: FieldMapping['match'], v: number): boolean {
  if (m.kind === 'value') return v === m.value;
  // A bound that isn't there is undefined, and no number compares with it.
  return (
    m.kind === 'range' &&
    !(
      v <= (m.gt as number) ||
      v < (m.gte as number) ||
      v >= (m.lt as number) ||
      v > (m.lte as number)
    )
  );
}

/** The place in `m` of the first that takes `v`; −1 for none. A loop: a table asks for every one of its cells. */
export function mappingAt(v: number, m: readonly FieldMapping[]): number {
  if (Number.isFinite(v))
    for (let i = 0; i < m.length; i++) {
      const x = m[i];
      if (x !== undefined && takes(x.match, v)) return i;
    }
  return -1;
}

/** The first of `m` that takes `v`; null for none. */
export const mappingOf = (
  v: number | null,
  m: readonly FieldMapping[] | undefined,
): FieldMapping | null => (m === undefined || v === null ? null : (m[mappingAt(v, m)] ?? null));
