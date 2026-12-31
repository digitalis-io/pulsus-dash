/**
 * Zoom and pan of a picture in units of its own on a canvas (plan of the canvas tools): pure. The
 * picture is `size` units large, from (0, 0) at its top left. A view is its scale and how far the
 * middle of the picture stands from the middle of the canvas, so a view means the same at every
 * place of the canvas. What an input does with it is `charts/usePanZoom.ts`.
 */

/** `s` px a unit; the middle of the whole is `px`, `py` px right of and below the canvas's. */
export interface View {
  readonly s: number;
  readonly px: number;
  readonly py: number;
}

/** A part of the picture, in units. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface Frame {
  /** The canvas, CSS px. */
  readonly w: number;
  readonly h: number;
  /** What stands over its edges, px: a fit stays between. */
  readonly pad: readonly [top: number, right: number, bottom: number, left: number];
  /** The whole, in units. */
  readonly size: readonly [x: number, y: number];
  /** `x`: only sideways; `py` is 0 and heights never change. */
  readonly axes: 'both' | 'x';
  /** The scale's limits. With `whole` the whole is the least. A fit may go below `least`. */
  readonly least: number;
  readonly most: number;
  /** `whole`: the view stays inside the picture, a soft pan gives a little. */
  readonly edge: 'free' | 'whole';
  /** Where a step zooms about, canvas px; without it the middle of what the pads leave. */
  readonly middle?: readonly [x: number, y: number];
}

/** How far a soft pan can go past the end: this part of what is in sight. */
const GIVE = 0.18;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** The px that the pads leave, at least 1. */
const roomX = (f: Frame): number => Math.max(1, f.w - f.pad[1] - f.pad[3]);
const roomY = (f: Frame): number => Math.max(1, f.h - f.pad[0] - f.pad[2]);

/** The scale at which the whole just fits. */
function wholeScale(f: Frame): number {
  const x = roomX(f) / f.size[0];
  return f.axes === 'x' ? x : Math.min(x, roomY(f) / f.size[1]);
}

/** The scale between its limits, coming from `now`: a fit may be past them, and is never passed the wrong way. */
function boundScale(s: number, now: number, f: Frame): number {
  const least = f.edge === 'whole' ? wholeScale(f) : f.least;
  const most = Math.max(least, f.most);
  return s < now ? Math.min(now, Math.max(least, s)) : Math.max(now, clamp(s, least, most));
}

/** What a pull of `d` past the end gives, and the pull that gives `g`. */
const given = (d: number, e: number): number => e * (1 - Math.exp(-d / (2 * e)));
const pulled = (g: number, e: number): number => -2 * e * Math.log(1 - Math.min(g / e, 0.999));

/** One axis of a view inside the whole: `p` is its `px` or `py`. */
interface Axis {
  readonly length: number;
  readonly before: number;
  readonly room: number;
  readonly size: number;
}

const axisX = (f: Frame): Axis => ({
  length: f.w,
  before: f.pad[3],
  room: roomX(f),
  size: f.size[0],
});
const axisY = (f: Frame): Axis => ({
  length: f.h,
  before: f.pad[0],
  room: roomY(f),
  size: f.size[1],
});

/** `p` with what lies past an end put through `past`; a picture smaller than the room stands in its middle. */
function held(p: number, s: number, a: Axis, past: (d: number, e: number) => number): number {
  const atStart = a.before - a.length / 2;
  const from = (atStart - p) / s + a.size / 2;
  const seen = a.room / s;
  const spare = a.size - seen;
  const lo = spare < 0 ? spare / 2 : 0;
  const hi = spare < 0 ? spare / 2 : spare;
  if (from >= lo && from <= hi) return p;
  const e = seen * GIVE;
  const to = from < lo ? lo - past(lo - from, e) : hi + past(from - hi, e);
  return atStart - (to - a.size / 2) * s;
}

function hold(v: View, f: Frame, past: (d: number, e: number) => number): View {
  const py = f.axes === 'x' ? 0 : v.py;
  if (f.edge === 'free') return { s: v.s, px: v.px, py };
  return {
    s: v.s,
    px: held(v.px, v.s, axisX(f), past),
    py: f.axes === 'x' ? 0 : held(py, v.s, axisY(f), past),
  };
}

const none = (): number => 0;

/** The view as `f` allows it: its scale in the limits, inside the whole where the edge says so. */
export function inside(v: View, f: Frame): View {
  return hold(
    {
      ...v,
      s: f.edge === 'whole' ? clamp(v.s, wholeScale(f), Math.max(wholeScale(f), f.most)) : v.s,
    },
    f,
    none,
  );
}

/** `v`, `factor` times as large; what is under the canvas's (`x`, `y`) stays there. */
export function zoomAt(v: View, factor: number, x: number, y: number, f: Frame): View {
  const s = boundScale(v.s * factor, v.s, f);
  const k = s / v.s;
  const mx = x - f.w / 2;
  const my = y - f.h / 2;
  return hold({ s, px: mx - (mx - v.px) * k, py: my - (my - v.py) * k }, f, none);
}

/** `v` moved by px. `soft`: past an end of the whole it gives a little instead of stopping. */
export function pan(v: View, dx: number, dy: number, f: Frame, soft = false): View {
  return hold({ s: v.s, px: v.px + dx, py: v.py + dy }, f, soft ? given : none);
}

/** The view that a soft pan turns into `v`: a drag that catches a view past the end starts from it. */
export function unsoft(v: View, f: Frame): View {
  return hold(v, f, pulled);
}

/** The x in sight between the pads, in units. */
export function rangeOf(v: View, f: Frame): readonly [from: number, to: number] {
  const from = (f.pad[3] - f.w / 2 - v.px) / v.s + f.size[0] / 2;
  return [from, from + roomX(f) / v.s];
}

/** The view that shows the x of `from` to `to` between the pads, as far as the limits allow. */
export function viewOf(from: number, to: number, f: Frame): View {
  const least = f.edge === 'whole' ? wholeScale(f) : f.least;
  const room = roomX(f);
  // Nothing wide is as close as it gets, about its place.
  const s = clamp(room / Math.max(0, to - from), least, Math.max(least, f.most));
  const middle = f.pad[3] + room / 2 - f.w / 2;
  const v = { s, px: middle - ((from + to) / 2 - f.size[0] / 2) * s, py: 0 };
  return hold(f.axes === 'x' ? v : { ...v, py: (f.pad[0] - f.pad[2]) / 2 }, f, none);
}

/**
 * The view that fits `rect` between the pads: by the tighter of width and height, in the middle;
 * with one axis by the width of what of it lies in the whole.
 */
export function fitTo(rect: Rect, f: Frame): View {
  if (f.axes === 'x') {
    const end = f.size[0];
    return viewOf(clamp(rect.x, 0, end), clamp(rect.x + rect.w, 0, end), f);
  }
  const s = Math.min(roomX(f) / rect.w, roomY(f) / rect.h, f.most);
  const v = {
    s,
    px: (f.pad[3] - f.pad[1]) / 2 - (rect.x + rect.w / 2 - f.size[0] / 2) * s,
    py: (f.pad[0] - f.pad[2]) / 2 - (rect.y + rect.h / 2 - f.size[1] / 2) * s,
  };
  return inside(v, f);
}

/** The view of the whole. */
export const wholeOf = (f: Frame): View => fitTo({ x: 0, y: 0, w: f.size[0], h: f.size[1] }, f);

/** Where a point of the picture stands on the canvas, px. */
export const xOf = (x: number, v: View, f: Frame): number =>
  f.w / 2 + v.px + (x - f.size[0] / 2) * v.s;
export const yOf = (y: number, v: View, f: Frame): number =>
  f.h / 2 + v.py + (y - f.size[1] / 2) * v.s;
