/** Which rows of a trace stand where, with the runs that are open (T23-042). */
import type { TraceRows } from '../read/protocol';

export interface ShownRows {
  /** The line of each row, from the top. */
  readonly lines: Int32Array;
  /** The row of each line; of one that is folded away that of its run. */
  readonly rowOf: Int32Array;
  /** The runs that are open. */
  readonly open: ReadonlySet<number>;
  /** Steps without a row of their own, and the rows that they are folded into. */
  readonly folded: number;
  readonly folds: number;
}

export function shownRows(rows: TraceRows, open: ReadonlySet<number>): ShownRows {
  const n = rows.line.length;
  const lines = new Int32Array(n);
  const rowOf = new Int32Array(n);
  let [row, folded, folds] = [0, 0, 0];
  for (let l = 0; l < n;) {
    lines[row] = l;
    const x = rows.line[l] ?? 0;
    const next = x >= 0 || open.has(-1 - x) ? l + 1 : (rows.end[l] ?? n);
    if (next > l + 1) {
      folds++;
      // Runs inside of it are no steps.
      for (let k = l + 1; k < next; k++) if ((rows.line[k] ?? 0) >= 0) folded++;
    }
    rowOf.fill(row, l, next);
    row++;
    l = next;
  }
  return { lines: lines.slice(0, row), rowOf, open, folded, folds };
}

/** The row in which a step stands, by itself or folded; -1: none. */
export const rowOfStep = (rows: TraceRows, shown: ShownRows, i: number): number => {
  const line = rows.at[i] ?? -1;
  return line < 0 ? -1 : (shown.rowOf[line] ?? -1);
};
