/** Which rows of a long list are drawn: those in sight and a few more on each side. */
export interface Sized {
  readonly height: number;
}

export interface Slice {
  readonly from: number;
  readonly to: number;
  /** The room of the rows before and after. */
  readonly before: number;
  readonly after: number;
}

/** Rows drawn beyond those in sight. */
const MORE = 6;

export function offsetsOf(items: readonly Sized[]): Float64Array {
  const out = new Float64Array(items.length + 1);
  items.forEach((x, i) => {
    out[i + 1] = (out[i] ?? 0) + x.height;
  });
  return out;
}

/** The item at a height. */
function at(offsets: Float64Array, y: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] ?? 0) <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The items in sight, `to` not among them. */
export function inSight(offsets: Float64Array, top: number, height: number) {
  const n = offsets.length - 1;
  return { from: Math.min(at(offsets, top), n), to: Math.min(at(offsets, top + height) + 1, n) };
}

export function sliceOf(offsets: Float64Array, top: number, height: number): Slice {
  const n = offsets.length - 1;
  const seen = inSight(offsets, top, height);
  const from = Math.max(0, seen.from - MORE);
  const to = Math.min(n, seen.to + MORE);
  return {
    from,
    to,
    before: offsets[from] ?? 0,
    after: (offsets[n] ?? 0) - (offsets[to] ?? 0),
  };
}

/** Where to scroll so that item `i` is whole in sight; `top` when it is. `clear`: the faded end of a list. */
export function scrollFor(
  offsets: Float64Array,
  i: number,
  top: number,
  height: number,
  clear: number,
): number {
  const from = offsets[i] ?? 0;
  const to = offsets[i + 1] ?? from;
  if (from < top) return from;
  const last = i === offsets.length - 2;
  const end = to + (last ? 0 : clear);
  return end > top + height ? end - height : top;
}
