/**
 * Which names of a scene of boxes are shown, and where (ADR-0100): the ones that must be shown
 * first, each above the ones it would cover, then each that touches none before it.
 */
import type { BoxPlaces } from '../engine/boxes';

/** A name as the page has it. */
export interface NameBox {
  readonly w: number;
  readonly h: number;
  readonly keep: boolean;
  /** Its place is at its middle, its start or its end; `over`: under it. */
  readonly side: 'middle' | 'start' | 'end' | 'over';
}

/** Room between two names, px. */
const GAP_X = 4;
const GAP_Y = 2;
/** What must be shown stays this far inside. */
const INSET = 6;

const left = { middle: 0.5, over: 0.5, start: 0, end: 1 } as const;

type Rect = readonly [left: number, top: number, right: number, bottom: number];

/** `y`, moved past each one it would cover until it is clear; null: that leads out of `lo` to `hi`. */
function clear(
  y: number,
  over: (top: number) => Rect | undefined,
  past: (t: Rect) => number,
  lo: number,
  hi: number,
): number | null {
  for (let t = over(y); t !== undefined; t = over(y)) {
    y = past(t);
    if (y < lo || y > hi) return null;
  }
  return y;
}

/** Each name's corner, CSS px; null: hidden. In the order given. */
export function placeNames(
  names: readonly NameBox[],
  at: BoxPlaces,
  wide: number,
  high: number,
): (readonly [x: number, y: number] | null)[] {
  const out: (readonly [number, number] | null)[] = names.map(() => null);
  const taken: Rect[] = [];
  const order = names.map((_, i) => i);
  order.sort((a, b) => Number(names[b]?.keep) - Number(names[a]?.keep) || a - b);
  for (const i of order) {
    const n = names[i];
    const p = at[i];
    if (n === undefined || p === undefined || (p[2] === 0 && !n.keep)) continue;
    let x = p[0] - n.w * left[n.side];
    let y = p[1] - (n.side === 'over' ? n.h + GAP_Y : n.h / 2);
    const outside = x + n.w < 0 || y + n.h < 0 || x > wide || y > high;
    if (outside) continue;
    const over = (top: number): Rect | undefined =>
      taken.find((t) => x < t[2] && x + n.w > t[0] && top < t[3] && top + n.h > t[1]);
    // The name of a floor stands inside the picture as long as its corner does.
    if (n.side === 'end' && p[0] > 0) x = Math.max(INSET, x);
    if (n.keep) {
      x = Math.max(INSET, Math.min(wide - n.w - INSET, x));
      y = Math.max(INSET, Math.min(high - n.h - INSET, y));
      y =
        clear(y, over, (t) => t[1] - n.h, INSET, high) ??
        clear(y, over, (t) => t[3], 0, high - n.h) ??
        y;
    } else if (over(y) !== undefined) continue;
    taken.push([x - GAP_X, y - GAP_Y, x + n.w + GAP_X, y + n.h + GAP_Y]);
    out[i] = [x, y];
  }
  return out;
}

/** Nearer than that a name is seen to be that of its box, px. */
const NEAR = 10;

/** The line from a name to its box, from the name's corner; no height: none is needed. */
export function stemOf(
  n: NameBox,
  [left, top]: readonly [x: number, y: number],
  [x, y]: readonly [x: number, y: number, ...rest: number[]],
): { readonly x: number; readonly y: number; readonly h: number } {
  const [above, below] = [y - (top + n.h), top - y];
  // Moved to a side it can't stand over its box: the line goes down from the end that is next to it.
  const at = Math.max(1, Math.min(n.w - 1, x - left));
  if (above > NEAR) return { x: at, y: n.h, h: above };
  if (below > NEAR) return { x: at, y: -below, h: below };
  return { x: at, y: 0, h: 0 };
}
