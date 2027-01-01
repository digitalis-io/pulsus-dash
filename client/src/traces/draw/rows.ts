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

export function shownRows(_rows: TraceRows, open: ReadonlySet<number>): ShownRows {
  return { lines: new Int32Array(0), rowOf: new Int32Array(0), open, folded: 0, folds: 0 };
}

/** The row in which a step stands, by itself or folded; -1: none. */
export const rowOfStep = (rows: TraceRows, shown: ShownRows, i: number): number => {
  const line = rows.at[i] ?? -1;
  return line < 0 ? -1 : (shown.rowOf[line] ?? -1);
};
