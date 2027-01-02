/** The lines of the map as curves from box to box, and which one is under the pointer. */
import type { Rect } from './layout';

/** Four points of a cubic: x, y of each. */
export type Curve = readonly [
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
];

const LOOP = 30;
/** Least bend. */
const BEND = 26;

/**
 * On: from the right side to the left one. Back to an earlier column: out at the left, in at the right. Within a column: out at the
 * right and in there. To itself: a loop at its upper right corner.
 */
export function curve(a: Rect, b: Rect): Curve {
  const [ya, yb] = [a.y + a.h / 2, b.y + b.h / 2];
  const [aRight, bRight] = [a.x + a.w, b.x + b.w];
  if (a === b) {
    const y = a.y + a.h / 4;
    return [aRight - LOOP / 2, a.y, aRight, a.y - LOOP, aRight + LOOP, y - 4, aRight, y];
  }
  if (b.x >= aRight) {
    const out = Math.max(BEND, (b.x - aRight) * 0.45);
    return [aRight, ya, aRight + out, ya, b.x - out, yb, b.x, yb];
  }
  if (bRight <= a.x) {
    const out = Math.max(BEND, (a.x - bRight) * 0.45);
    return [a.x, ya, a.x - out, ya, bRight + out, yb, bRight, yb];
  }
  const out = Math.min(60, BEND + Math.abs(yb - ya) * 0.12);
  return [aRight, ya, aRight + out, ya, bRight + out, yb, bRight, yb];
}

/** The point at `t`, 0 to 1. */
export function pointAt(c: Curve, t: number): readonly [x: number, y: number] {
  const u = 1 - t;
  const [a, b, d, e] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return [a * c[0] + b * c[2] + d * c[4] + e * c[6], a * c[1] + b * c[3] + d * c[5] + e * c[7]];
}

const STEPS = 24;

/** How far `x`, `y` is from the curve, px; no nearer than `within`: Infinity. */
export function distance(c: Curve, x: number, y: number, within: number): number {
  const xs = [c[0], c[2], c[4], c[6]];
  const ys = [c[1], c[3], c[5], c[7]];
  // A curve stays within its four points.
  if (
    x < Math.min(...xs) - within ||
    x > Math.max(...xs) + within ||
    y < Math.min(...ys) - within ||
    y > Math.max(...ys) + within
  )
    return Infinity;
  let least = Infinity;
  let [px, py] = [c[0], c[1]];
  for (let i = 1; i <= STEPS; i++) {
    const [qx, qy] = pointAt(c, i / STEPS);
    const [dx, dy] = [qx - px, qy - py];
    const long = dx * dx + dy * dy;
    const t = long === 0 ? 0 : Math.min(1, Math.max(0, ((x - px) * dx + (y - py) * dy) / long));
    least = Math.min(least, Math.hypot(x - px - t * dx, y - py - t * dy));
    [px, py] = [qx, qy];
  }
  return least <= within ? least : Infinity;
}

/** The curve nearest to a place, no further than `within` px; -1: none. */
export function nearest(curves: readonly Curve[], x: number, y: number, within: number): number {
  let at = -1;
  let least = Infinity;
  curves.forEach((c, i) => {
    const d = distance(c, x, y, within);
    if (d < least) [at, least] = [i, d];
  });
  return at;
}

/** Px of a line: more calls, thicker. `most`: the most on the map. */
export const width = (rate: number | null, most: number): number =>
  1.25 + (most > 0 ? 5 * Math.sqrt((rate ?? 0) / most) : 0);
