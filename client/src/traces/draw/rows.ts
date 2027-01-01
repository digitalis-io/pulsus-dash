/** Which rows of a trace stand where, with the runs that are open (T23-042). */
import type { TraceRows } from '../read/protocol';
import { firstWhere, holderAt } from './find';
import { namesOf, nsOf, TOP, type Scene, type Sight } from './scene';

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

/** The height of a row: the more there are, the lower, but never as they open. */
const LEAST_H = 24;
const MOST_H = 30;
/** What is left free below the last one. */
const BOTTOM = 14;

export const rowHeight = ({ closed }: TraceRows, height: number): number =>
  Math.max(LEAST_H, Math.min(MOST_H, Math.floor((height - TOP - BOTTOM) / Math.max(1, closed))));

/** The height of all rows, `h` px each. */
export const allRows = (shown: ShownRows, h = MOST_H): number =>
  TOP + BOTTOM + shown.lines.length * h;

/** How far the rows are scrolled, and how high each is, px. */
export interface RowsAt {
  readonly top: number;
  readonly h: number;
}

/** The bar of a step in its row, from the row's top. */
export const barBox = (h: number): { readonly y: number; readonly h: number } => {
  const own = Math.round(h * 0.5);
  return { y: Math.round((h - own) / 2), h: own };
};

/** The steps of run `k`. */
export const stepsOf = (rows: TraceRows, k: number): Uint32Array =>
  rows.of.subarray(rows.runsAt[k] ?? 0, rows.runsAt[k + 1] ?? 0);

/** The lines of the failed steps below `line`, that of a run: its own steps and all that they called. */
export function failuresOf({ failures, end }: TraceRows, line: number): Uint32Array {
  const first = (l: number): number =>
    firstWhere(0, failures.length, (at) => (failures[at] ?? 0) >= l);
  return failures.subarray(first(line), first(end[line] ?? 0));
}

/** Calls `f` with each step of run `k` in sight, by start. */
export function eachOfRun(
  s: Scene,
  rows: TraceRows,
  k: number,
  v: Sight,
  f: (i: number) => void,
): void {
  const { start, end } = s.cols;
  const last = rows.runsAt[k + 1] ?? 0;
  const first = firstWhere(rows.runsAt[k] ?? 0, last, (at) => (rows.until[at] ?? 0) >= v.from);
  for (let at = first; at < last; at++) {
    const i = rows.of[at] ?? 0;
    if ((start[i] ?? 0) > v.to) return;
    if ((end[i] ?? 0) >= v.from) f(i);
  }
}

export interface RowHit {
  readonly row: number;
  /** The step there, -1: none. */
  readonly i: number;
  /** The run whose row it is, -1: it is a step's. */
  readonly run: number;
  readonly onName: boolean;
}

/** Beside a bar by so many px is still on it: most are thin. */
const NEAR = 4;

/** What is under a point of the canvas, `w` wide; null: no row. */
export function rowAt(
  s: Scene,
  shown: ShownRows,
  at: RowsAt,
  v: Sight,
  w: number,
  x: number,
  y: number,
): RowHit | null {
  const { rows } = s.facts;
  const row = Math.floor((y - TOP + at.top) / at.h);
  const line = shown.lines[row];
  if (rows === null || y < TOP || line === undefined) return null;
  const own = rows.line[line] ?? 0;
  const run = own < 0 ? -1 - own : -1;
  const names = namesOf(s.facts, w);
  if (x < names) return { row, i: run < 0 ? own : -1, run, onName: true };
  const ns = nsOf(x, v, w, names);
  const near = (NEAR * (v.to - v.from)) / Math.max(1, w - names);
  const { start, end } = s.cols;
  if (run < 0) {
    const on = ns >= (start[own] ?? 0) - near && ns <= (end[own] ?? 0) + near;
    return { row, i: on ? own : -1, run, onName: false };
  }
  // Who held then may be a step below one of them.
  const holder = holderAt(s, ns);
  if (holder >= 0 && rowOfStep(rows, shown, holder) === row)
    return { row, i: holder, run, onName: false };
  let best = -1;
  let least = Infinity;
  eachOfRun(s, rows, run, { from: ns - near, to: ns + near }, (i) => {
    const [a, b] = [start[i] ?? 0, end[i] ?? 0];
    // The nearest; of those at work then the shortest.
    const far = Math.max(a - ns, ns - b, 0) * 1e6 + (b - a);
    if (far < least) [best, least] = [i, far];
  });
  return { row, i: best, run, onName: false };
}
