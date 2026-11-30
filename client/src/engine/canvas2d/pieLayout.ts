/** Stub (tests first, #175). */
import type { CategoryRow } from '../../data/frames';

export interface Wedge {
  readonly key: string;
  readonly a0: number;
  readonly a1: number;
  readonly pattern: string;
}

export interface PieLayout {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly inner: number;
  readonly wedges: readonly Wedge[];
}

export function pieLayout(
  _rows: readonly CategoryRow[],
  _w: number,
  _h: number,
  _donut: boolean,
): PieLayout {
  return { cx: 0, cy: 0, r: 0, inner: 0, wedges: [] };
}
