/**
 * The picture of the find page as numbers (SRF-040): how many steps began in each stretch of time and took so long. The
 * source counts durations in doublings, so a row is one doubling; from a list of traces the same rows are made here.
 */
import type { TracesAnswer, TraceSummary } from '../../../api/traces';
import { LOG_LADDER_MS, logGrid } from '../../../data/step';
import type { TraceSelected } from '../../../state/tracesParams';

export interface DurationGrid {
  /** Column `c` is the time from `from + c * step` on, in ms. */
  readonly from: number;
  readonly step: number;
  readonly columns: number;
  /** Row `r` has what took more than 2^(low + r - 1) ns, up to 2^(low + r) ns; the lowest one also all below. */
  readonly low: number;
  readonly rows: number;
  /** Row by row. */
  readonly counts: Float64Array;
  readonly most: number;
  readonly total: number;
}

export interface Cell {
  readonly c: number;
  readonly r: number;
}

/** 1 µs: whatever is shorter stands with it. */
const LEAST = 10;
/** A cell's least width, px; where that leaves few columns, they may be narrower. */
const CELL = 10;
const NARROW = 5;
const FEW = 30;

const rowOfNs = (ns: number): number =>
  Math.max(LEAST, Math.ceil(Math.log2(Math.max(1, ns)) - 1e-9));

/** Columns that are wide enough to be pressed, and the time that whole ones cover. */
export function timeOf(from: number, to: number, widthPx: number) {
  const fit = (cell: number) => logGrid(from, to, Math.max(4, Math.floor(widthPx / cell)));
  const wide = fit(CELL);
  const isFew = wide !== null && (to - from) / wide.stepMs < FEW;
  const g = isFew ? fit(NARROW) : wide;
  const step = g?.stepMs ?? LOG_LADDER_MS.at(-1) ?? to - from;
  const start = Math.floor(from / step) * step;
  return { from: start, to: Math.max(start + step, Math.ceil(to / step) * step), step };
}
export type GridTime = ReturnType<typeof timeOf>;

function gridOf(t: GridTime, each: (put: (c: number, k: number, n: number) => void) => void) {
  const columns = Math.round((t.to - t.from) / t.step);
  const cells: [c: number, k: number, n: number][] = [];
  each((c, k, n) => {
    if (c >= 0 && c < columns && n > 0) cells.push([c, k, n]);
  });
  const ks = cells.map(([, k]) => k);
  const low = ks.reduce((a, b) => Math.min(a, b), Infinity);
  const rows = cells.length === 0 ? 0 : ks.reduce((a, b) => Math.max(a, b), low) - low + 1;
  const counts = new Float64Array(columns * rows);
  let [most, total] = [0, 0];
  for (const [c, k, n] of cells) {
    const at = (k - low) * columns + c;
    const now = (counts[at] ?? 0) + n;
    counts[at] = now;
    most = Math.max(most, now);
    total += n;
  }
  const grid: DurationGrid = {
    from: t.from,
    step: t.step,
    columns,
    low: cells.length === 0 ? LEAST : low,
    rows,
    counts,
    most,
    total,
  };
  return grid;
}

type Series = Extract<TracesAnswer, { kind: 'series' }>;

/** Of the numbers of `histogram_over_time`. The one at `t` is about the step before it. */
export function gridOfSeries(a: Series, asked: GridTime): DurationGrid {
  const t = { ...asked, step: a.step };
  return gridOf(t, (put) => {
    for (const f of a.frames) {
      const seconds = Number(f.labels['__bucket']);
      if (!(seconds >= 0)) continue;
      const k = rowOfNs(seconds * 1e9);
      f.timestamps.forEach((at, i) => {
        put(Math.round((at - t.from) / t.step) - 1, k, Number(f.values[i] ?? 0));
      });
    }
  });
}

/** Of the traces of a search, by the durations of whole requests. */
export const gridOfTraces = (traces: readonly TraceSummary[], t: GridTime): DurationGrid =>
  gridOf(t, (put) => {
    for (const x of traces)
      put(Math.floor((startOf(x) - t.from) / t.step), rowOfNs(x.duration_ns), 1);
  });

/** When a trace began, ms. */
export const startOf = (t: TraceSummary): number => Number(t.start_ns.slice(0, -6) || '0');

export const countAt = (g: DurationGrid, { c, r }: Cell): number =>
  g.counts[r * g.columns + c] ?? 0;

/** The least and the greatest duration of a row, ns; its least isn't in it. */
export function rowBounds(g: DurationGrid, r: number): readonly [min: number, max: number] {
  const k = g.low + r;
  return [k <= LEAST ? 0 : 2 ** (k - 1), 2 ** k];
}

/** The scale of the picture: whole powers of ten around all rows, ns; three of them at least. */
export function decadesOf(g: DurationGrid): readonly [low: number, high: number] {
  if (g.rows === 0) return [6, 10];
  const low = Math.floor(Math.log10(2 ** (g.low - 1)));
  const high = Math.ceil(Math.log10(2 ** (g.low + g.rows - 1)));
  return [Math.max(0, Math.min(low, high - 3)), high];
}

/** Between two cells, whichever comes first. */
export function selectionOf(g: DurationGrid, a: Cell, b: Cell): TraceSelected {
  const [left, right] = a.c < b.c ? [a.c, b.c] : [b.c, a.c];
  const [under, over] = a.r < b.r ? [a.r, b.r] : [b.r, a.r];
  return {
    from: g.from + left * g.step,
    to: g.from + (right + 1) * g.step,
    min: rowBounds(g, under)[0],
    max: rowBounds(g, over)[1],
  };
}

/** How a cell lies to a selection: an address may have been written for other cells, or have durations between two rows. */
function lies(g: DurationGrid, s: TraceSelected, { c, r }: Cell): 'in' | 'partly' | 'out' {
  const from = g.from + c * g.step;
  const to = from + g.step;
  const [min, max] = rowBounds(g, r);
  if (to <= s.from || from >= s.to || max <= s.min || min >= s.max) return 'out';
  return from >= s.from && to <= s.to && min >= s.min && max <= s.max ? 'in' : 'partly';
}

/** Whether some of a cell is selected. */
export const isInside = (g: DurationGrid, s: TraceSelected, cell: Cell): boolean =>
  lies(g, s, cell) !== 'out';

/** How many the selected cells have, those that it cuts as a whole. */
export function countIn(g: DurationGrid, s: TraceSelected): number {
  let n = 0;
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.columns; c++) if (isInside(g, s, { c, r })) n += countAt(g, { c, r });
  return n;
}

/** How many are selected; null where the picture doesn't know: the selection cuts a cell, or has time that isn't in it. */
export function countOf(g: DurationGrid, s: TraceSelected): number | null {
  if (s.from < g.from || s.to > g.from + g.columns * g.step) return null;
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.columns; c++)
      if (countAt(g, { c, r }) > 0 && lies(g, s, { c, r }) === 'partly') return null;
  return countIn(g, s);
}

/** The slowest `n` or a few more, over the whole time or within a selection of whole cells; null when there is nothing. */
export function slowest(
  g: DurationGrid,
  n: number,
  within: TraceSelected | null = null,
): TraceSelected | null {
  if (g.rows === 0) return null;
  const all = within ?? selectionOf(g, { c: 0, r: 0 }, { c: g.columns - 1, r: g.rows - 1 });
  const rows = Array.from({ length: g.rows }, (_, r) => rowBounds(g, r)).filter(
    ([min, max]) => min >= all.min && max <= all.max,
  );
  const max = rows.at(-1)?.[1] ?? all.max;
  let some: TraceSelected | null = null;
  for (const [min] of rows.reverse()) {
    const top = { ...all, min, max };
    const found = countIn(g, top);
    if (found > 0) some = top;
    if (found >= n) break;
  }
  return some;
}

/** The cell of another picture that stands where `cell` stood, the nearest one where there is none. */
export function sameCell(was: DurationGrid, g: DurationGrid, { c, r }: Cell): Cell {
  const at = was.from + (c + 0.5) * was.step;
  const clip = (x: number, n: number): number => Math.max(0, Math.min(n - 1, x));
  return {
    c: clip(Math.floor((at - g.from) / g.step), g.columns),
    r: clip(r + was.low - g.low, g.rows),
  };
}

/** A selection is of this window: any of its time is. */
export const isInTime = (g: DurationGrid, s: TraceSelected): boolean =>
  s.to > g.from && s.from < g.from + g.columns * g.step;
