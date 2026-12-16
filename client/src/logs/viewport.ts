/**
 * The log list's position over its own index space (T26 §5.6, T26-060 to T26-066; #379): a list
 * of `length` rows and, at index `length`, its tail sentinel or footer. The position is the row at
 * the viewport's top and the pixels of it above the top; there is no native vertical scroll range.
 * Pure: heights come from `RowHeights` (measured, else estimated), and with `uniformPx` every row
 * has that height, so moves and the end are O(1) whatever the length.
 */

export interface ScrollPos {
  readonly index: number;
  readonly offset: number;
}

/** `heightAt(length)`: the tail sentinel or footer. `uniformPx`: every row `[0, length)` is that
 *  high (moves are then O(1)). */
export interface RowHeights {
  readonly length: number;
  heightAt(i: number): number;
  readonly uniformPx?: number | undefined;
}

/** Rows laid out above and below the visible ones (T26-061). */
export const OVERSCAN = 10;
/** A wheel at an end is still the list's this long after it moved (T26-062). */
export const LATCH_MS = 300;
/** Momentum's time constant (T26-063). */
export const MOMENTUM_TAU_MS = 325;
/** Momentum stops below this speed, px/ms (T26-063). */
export const MOMENTUM_MIN = 0.02;
/** A wheel event over this many px (a mouse notch) glides (T26-062). */
export const WHEEL_GLIDE_PX = 72;
/** The scrollbar column and the thumb's least height (T26-065). */
export const SCROLLBAR_PX = 12;
export const THUMB_MIN_PX = 24;
/** The release velocity is taken over the last this many ms of a drag (T26-063). */
export const MOMENTUM_WINDOW_MS = 100;

const ZERO: ScrollPos = { index: 0, offset: 0 };

/** Float residue of summed glide steps (1e−14 px) is no offset. */
const snap = (x: number): number => (Math.abs(x - Math.round(x)) < 1e-6 ? Math.round(x) : x);

const before = (a: ScrollPos, b: ScrollPos): boolean =>
  a.index < b.index || (a.index === b.index && a.offset < b.offset);

/** The last position: the sentinel's bottom on the viewport's bottom; `{0, 0}` when everything
 *  fits. O(1) with `uniformPx`, else O(rows in a viewport). */
export function endPos(h: RowHeights, vp: number): ScrollPos {
  const n = h.length;
  let room = vp - h.heightAt(n);
  if (room <= 0) return { index: n, offset: -room };
  const u = h.uniformPx;
  if (u !== undefined && u > 0) {
    const k = Math.ceil(room / u);
    return k > n ? ZERO : { index: n - k, offset: k * u - room };
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    const px = h.heightAt(i);
    if (px >= room) return { index: i, offset: px - room };
    room -= px;
  }
  return ZERO;
}

/** The position `dy` px further down (up when negative), clamped to `[{0, 0}, endPos]`; `moved`
 *  is the px it moved, signed. O(1) with `uniformPx`, else O(rows passed). */
export function movePos(
  p: ScrollPos,
  dy: number,
  h: RowHeights,
  vp: number,
): { pos: ScrollPos; moved: number } {
  const end = endPos(h, vp);
  const u = h.uniformPx;
  if (u !== undefined && u > 0) {
    const at = p.index * u + p.offset;
    const to = snap(Math.min(Math.max(at + dy, 0), end.index * u + end.offset));
    const index = Math.min(Math.floor(to / u), h.length);
    return { pos: { index, offset: to - index * u }, moved: to - at };
  }
  // A position past the end (rows gone, the sentinel shorter) comes back to the end first.
  if (before(end, p)) {
    const back = -distance(end, p, h);
    const r = movePos(end, Math.min(0, dy - back), h, vp);
    return { pos: r.pos, moved: back + r.moved };
  }
  let index = p.index;
  let offset = p.offset;
  let moved = 0;
  if (dy > 0) {
    let left = dy;
    while (left > 0) {
      const room = index === end.index ? end.offset - offset : h.heightAt(index) - offset;
      if (left < room || index === end.index) {
        const step = Math.min(left, room);
        offset += step;
        moved += step;
        break;
      }
      left -= room;
      moved += room;
      index += 1;
      offset = 0;
    }
  } else if (dy < 0) {
    let left = -dy;
    while (left > 0) {
      if (left <= offset) {
        offset -= left;
        moved -= left;
        break;
      }
      left -= offset;
      moved -= offset;
      offset = 0;
      if (index === 0) break;
      index -= 1;
      offset = h.heightAt(index);
    }
  }
  return { pos: { index, offset: snap(offset) }, moved };
}

/** px from `a` down to `b` (b at or after a), walking the rows between. */
function distance(a: ScrollPos, b: ScrollPos, h: RowHeights): number {
  let px = -a.offset;
  for (let i = a.index; i < b.index; i += 1) px += h.heightAt(i);
  return px + b.offset;
}

/** The rows to show at `p`: `OVERSCAN` rows above the top row, every visible row and `OVERSCAN`
 *  below the last visible one (the sentinel included: `end ≤ length + 1`); `tops[k]` is row
 *  `first + k`'s top from row `first`'s, `above` the px of rows `[first, index)`. */
export function layoutRows(
  p: ScrollPos,
  vp: number,
  h: RowHeights,
): { first: number; end: number; tops: Float64Array; above: number } {
  const n = h.length;
  const index = Math.min(Math.max(p.index, 0), n);
  const first = Math.max(0, index - OVERSCAN);
  let last = index;
  let covered = h.heightAt(index) - p.offset;
  while (covered < vp && last < n) {
    last += 1;
    covered += h.heightAt(last);
  }
  const end = Math.min(n + 1, last + 1 + OVERSCAN);
  const tops = new Float64Array(end - first);
  let y = 0;
  let above = 0;
  for (let i = first; i < end; i += 1) {
    tops[i - first] = y;
    if (i === index) above = y;
    y += h.heightAt(i);
  }
  return { first, end, tops, above };
}

/** The row fraction `(index + offset / height) / length` (T26-065): unknown heights never move
 *  it. */
export function fractionOf(p: ScrollPos, h: RowHeights): number {
  if (h.length <= 0) return 0;
  const px = h.heightAt(p.index);
  return (p.index + (px > 0 ? p.offset / px : 0)) / h.length;
}

/** The position at row fraction `f`, clamped to `[{0, 0}, endPos]`. */
export function posAtFraction(f: number, h: RowHeights, vp: number): ScrollPos {
  const end = endPos(h, vp);
  const x = Math.max(0, f) * h.length;
  // A fraction landing on a row's start comes back on that row, not at the end of the one above.
  const index = Math.floor(x + 1e-9);
  if (index >= h.length) return end;
  const p = { index, offset: Math.max(0, (x - index) * h.heightAt(index)) };
  return before(end, p) ? end : p;
}

/** The position after `removedBefore` rows went before it (rows added before: negative); at
 *  least `{0, 0}`. */
export function shiftForEviction(p: ScrollPos, removedBefore: number): ScrollPos {
  const index = p.index - removedBefore;
  return index < 0 ? ZERO : { index, offset: p.offset };
}

/** Momentum `v(t) = v₀ · e^(−t / τ)` (T26-063): a step returns the px travelled in it, signed;
 *  done once the speed is below `MOMENTUM_MIN`. */
export class Momentum {
  private t = 0;
  private stopped: boolean;
  constructor(private readonly v0: number) {
    this.stopped = Math.abs(v0) < MOMENTUM_MIN;
  }
  get done(): boolean {
    return this.stopped;
  }
  step(dtMs: number): number {
    if (this.stopped || dtMs <= 0) return 0;
    const a = Math.exp(-this.t / MOMENTUM_TAU_MS);
    this.t += dtMs;
    const b = Math.exp(-this.t / MOMENTUM_TAU_MS);
    if (Math.abs(this.v0) * b < MOMENTUM_MIN) this.stopped = true;
    return this.v0 * MOMENTUM_TAU_MS * (a - b);
  }
}

/** A wheel event's px: pixels as they are, lines × 24, pages × (the viewport − 24). */
export function wheelPixels(e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, vp: number): number {
  if (e.deltaMode === 1) return e.deltaY * 24;
  if (e.deltaMode === 2) return e.deltaY * Math.max(24, vp - 24);
  return e.deltaY;
}

/** Whether `el` can scroll further in `sign`'s direction. */
export function canScroll(el: HTMLElement, sign: 1 | -1): boolean {
  return sign < 0 ? el.scrollTop > 0 : el.scrollTop < el.scrollHeight - el.clientHeight - 1;
}
