/** The picture of the find page as numbers. Not built yet. */
import type { TracesAnswer, TraceSummary } from '../../../api/traces';
import type { TraceSelected } from '../../../state/tracesParams';

export interface DurationGrid {
  readonly columns: number;
  readonly rows: number;
  readonly most: number;
  readonly total: number;
}
interface Cell {
  readonly c: number;
  readonly r: number;
}
interface GridTime {
  readonly from: number;
  readonly to: number;
  readonly step: number;
}
const NONE: DurationGrid = { columns: 0, rows: 0, most: 0, total: 0 };

export const timeOf = (from: number, to: number, _widthPx: number): GridTime => ({ from, to, step: 0 });
export const gridOfSeries = (_a: TracesAnswer, _t: GridTime): DurationGrid => NONE;
export const gridOfTraces = (_a: readonly TraceSummary[], _t: GridTime): DurationGrid => NONE;
export const countAt = (_g: DurationGrid, _c: Cell): number => 0;
export const countIn = (_g: DurationGrid, _s: TraceSelected): number => 0;
export const rowBounds = (_g: DurationGrid, _r: number): readonly [number, number] => [0, 0];
export const decadesOf = (_g: DurationGrid): readonly [number, number] => [0, 0];
export const isInside = (_g: DurationGrid, _s: TraceSelected, _c: Cell): boolean => false;
export const selectionOf = (_g: DurationGrid, _a: Cell, _b: Cell): TraceSelected => ({
  from: 0,
  to: 0,
  min: 0,
  max: 0,
});
export const slowest = (g: DurationGrid, _n: number): TraceSelected =>
  selectionOf(g, { c: 0, r: 0 }, { c: 0, r: 0 });
