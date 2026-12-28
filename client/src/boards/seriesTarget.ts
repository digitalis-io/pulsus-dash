/**
 * The name that a series of a time chart is matched by when its colour is set from the legend (#888 D4; T28
 * §4.2): its shown name; where another series has that too, its label text; and why there may be none. Pure.
 */
import { normaliseName, type FieldInfo } from '../vis/fields';
import type { FieldTarget } from './columnFormat';
import { MAX_FIELD_NAME } from './fields';

/**
 * `long`: no name of it fits in a matcher; `twins`: another query's series has its name and its labels, so a
 * name would colour both.
 */
export type NoTarget = 'long' | 'twins';

/** How `series` alone, one of `all`, is matched. */
export function seriesTarget(series: FieldInfo, all: readonly FieldInfo[]): FieldTarget | NoTarget {
  // As a name matcher reads them: either is a match.
  const holders = (name: string): number => {
    const n = normaliseName(name);
    return all.filter((f) => normaliseName(f.shownName) === n || normaliseName(f.labelText) === n)
      .length;
  };
  const own = [series.shownName, series.labelText].filter((x) => x !== '' && holders(x) === 1);
  if (own.length === 0) return 'twins';
  const name = own.find((x) => Array.from(x).length <= MAX_FIELD_NAME);
  return name === undefined ? 'long' : { own, name };
}
