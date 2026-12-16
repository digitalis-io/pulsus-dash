/**
 * Context lines around Filter lines hits (T26-023; #373): the stage of the shown-list pipeline
 * (T26-020) between Filter lines and dedupe. With Context `N` every held row within `N` rows of a
 * hit, in display order, is shown; ranges are clipped to the held range, and ranges that overlap or
 * touch merge into one **run**. The first row of a run after skipped held rows carries the gap
 * (the count of rows skipped). The sequence is built in one pass over the hits, as runs; a row is
 * read through its run (the last run read is kept, so in-order reads do not search).
 */
import type { ShownSequence } from './dedupe';
import type { OrdRange } from './logBuffer';

/** Context lines: 0 is None. */
export type ContextLines = 0 | 2 | 5 | 10;
/** The Context lines choices in menu order (T26-025). */
export const CONTEXT_CHOICES = [0, 2, 5, 10] as const;

const ONE = (): number => 1;

/**
 * The shown sequence of the first `n` of `hits` (ascending held ordinals) with `ctx` held rows each
 * side, clipped to `held`. A hit outside `held` shows nothing. Each build is a new `source`, so a
 * dedupe stage over it rebuilds.
 */
export function contextSequence(
  hits: ArrayLike<number>,
  n: number,
  held: OrdRange,
  ctx: 2 | 5 | 10,
): ShownSequence {
  const count = Math.max(0, Math.min(n, hits.length));
  // Runs: held ordinals [from, to), the shown row of each run's first row, and its first hit.
  const runFrom: number[] = [];
  const runTo: number[] = [];
  const runRow: number[] = [];
  const runHit: number[] = [];
  /** The hits inside `held`, ascending (`runHit` indexes them). */
  const inside: number[] = [];
  let rows = 0;
  for (let k = 0; k < count; k += 1) {
    const h = hits[k] ?? -1;
    if (h < held.from || h >= held.to) continue;
    const from = Math.max(held.from, h - ctx);
    const to = Math.min(held.to, h + ctx + 1);
    const last = runTo.length - 1;
    const lastTo = runTo[last];
    if (lastTo !== undefined && from <= lastTo) {
      // Overlapping or touching: the run grows.
      if (to > lastTo) {
        rows += to - lastTo;
        runTo[last] = to;
      }
    } else {
      runFrom.push(from);
      runTo.push(to);
      runRow.push(rows);
      runHit.push(inside.length);
      rows += to - from;
    }
    inside.push(h);
  }
  const runs = runFrom.length;
  runRow.push(rows);
  runHit.push(inside.length);

  /** The last run read. */
  let at = 0;
  /** The run holding shown row i (0 ≤ i < rows). */
  const runOf = (i: number): number => {
    if (i >= (runRow[at] ?? 0) && i < (runRow[at + 1] ?? rows)) return at;
    if (i >= (runRow[at + 1] ?? rows) && i < (runRow[at + 2] ?? rows)) {
      at += 1;
      return at;
    }
    let lo = 0;
    let hi = runs - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if ((runRow[mid] ?? 0) <= i) lo = mid;
      else hi = mid - 1;
    }
    at = lo;
    return lo;
  };
  const ordIn = (r: number, i: number): number => (runFrom[r] ?? 0) + (i - (runRow[r] ?? 0));

  return {
    length: rows,
    ordAt: (i) => (i >= 0 && i < rows ? ordIn(runOf(i), i) : -1),
    hitAt: (i) => {
      if (i < 0 || i >= rows) return false;
      const r = runOf(i);
      const o = ordIn(r, i);
      // The run's hits, ascending.
      let lo = runHit[r] ?? 0;
      let hi = (runHit[r + 1] ?? lo) - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const h = inside[mid] ?? -1;
        if (h === o) return true;
        if (h < o) lo = mid + 1;
        else hi = mid - 1;
      }
      return false;
    },
    gapBefore: (i) => {
      if (i < 0 || i >= rows) return 0;
      const r = runOf(i);
      if (i !== runRow[r]) return 0;
      const prevEnd = r > 0 ? (runTo[r - 1] ?? held.from) : held.from;
      return (runFrom[r] ?? prevEnd) - prevEnd;
    },
    countAt: ONE,
    source: {},
  };
}
