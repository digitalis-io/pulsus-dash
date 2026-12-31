/**
 * Which names of a scene of boxes are shown, and where (ADR-0100): the ones that must be shown
 * first, then each that touches none before it.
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

/** Each name's corner, CSS px; null: hidden. In the order given. */
export function placeNames(
  names: readonly NameBox[],
  at: BoxPlaces,
  wide: number,
  high: number,
): (readonly [x: number, y: number] | null)[] {
  const out: (readonly [number, number] | null)[] = names.map(() => null);
  const taken: (readonly [number, number, number, number])[] = [];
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
    if (n.keep) {
      x = Math.max(INSET, Math.min(wide - n.w - INSET, x));
      y = Math.max(INSET, Math.min(high - n.h - INSET, y));
    } else if (taken.some((t) => x < t[2] && x + n.w > t[0] && y < t[3] && y + n.h > t[1]))
      continue;
    taken.push([x - GAP_X, y - GAP_Y, x + n.w + GAP_X, y + n.h + GAP_Y]);
    out[i] = [x, y];
  }
  return out;
}
