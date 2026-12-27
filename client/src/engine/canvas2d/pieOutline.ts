/**
 * The SVG paths of a pie's wedges over the canvas (T22-001, T22-004): the hit area and focus ring,
 * and a lit wedge's rim, on the shapes `pie.ts` draws. In `3d` and `raised` a wedge is its part of
 * the top with what shows of its walls: the outer one under the front half, and the inner one through
 * the hole, down to the hole's near edge.
 */
import { polar, type PieLayout, type Wedge } from './pieLayout';

const f = (n: number): string => n.toFixed(2);
type Point = { readonly x: number; readonly y: number };
const p = (q: Point): string => `${f(q.x)} ${f(q.y)}`;
const isWhole = (w: Wedge): boolean => w.a1 - w.a0 >= 2 * Math.PI - 1e-9;

/** A ring segment of a flat pie, or a sector without a hole. */
function segment(l: PieLayout, w: Wedge, inner: number, r: number): string {
  const arc = (rad: number, large: number, sweep: 0 | 1, to: Point): string =>
    `A ${f(rad)} ${f(rad)} 0 ${String(large)} ${String(sweep)} ${p(to)}`;
  if (isWhole(w)) {
    // A full circle is two half arcs.
    const circle = (rad: number, sweep: 0 | 1): string => {
      const [a, b] = [polar(l, w.a0, rad), polar(l, w.a0 + Math.PI, rad)];
      return `M ${p(a)} ${arc(rad, 1, sweep, b)} ${arc(rad, 1, sweep, a)} Z`;
    };
    return inner > 0 ? `${circle(r, 1)} ${circle(inner, 0)}` : circle(r, 1);
  }
  const large = w.a1 - w.a0 > Math.PI ? 1 : 0;
  const outer = `L ${p(polar(l, w.a0, r))} ${arc(r, large, 1, polar(l, w.a1, r))}`;
  return inner > 0
    ? `M ${p(polar(l, w.a0, inner))} ${outer} L ${p(polar(l, w.a1, inner))} ${arc(inner, large, 0, polar(l, w.a0, inner))} Z`
    : `M ${p({ x: l.cx, y: l.cy })} ${outer} Z`;
}

/** The step of an outline with walls (radians): its chords stay within 0.05 px of the ellipse. */
const STEP = Math.PI / 90;

/** The angles of `w` in steps, with the ellipse's sides (0 and π) among them. */
function angles(w: Wedge): number[] {
  const n = Math.max(1, Math.ceil((w.a1 - w.a0) / STEP));
  const out = Array.from({ length: n + 1 }, (_, i) => w.a0 + ((w.a1 - w.a0) * i) / n);
  for (const side of [0, Math.PI]) if (side > w.a0 && side < w.a1) out.push(side);
  return out.sort((a, b) => a - b);
}

/** The outer silhouette at the radius `r`: the top's edge behind, the wall's foot in front. */
function outerEdge(l: PieLayout, w: Wedge, r: number): Point[] {
  const all = angles(w);
  return all.flatMap((a, i): Point[] => {
    const top = polar(l, a, r);
    const foot = { x: top.x, y: top.y + l.depth };
    // At a side the silhouette runs straight down (or up) the wall.
    if (a === 0) return i === 0 ? [foot] : i === all.length - 1 ? [top] : [top, foot];
    if (a === Math.PI) return i === 0 ? [top] : i === all.length - 1 ? [foot] : [foot, top];
    return [Math.sin(a) > 0 ? foot : top];
  });
}

/** The hole's silhouette: the inner wall's foot behind, as far as the near edge lets it show. */
function innerEdge(l: PieLayout, w: Wedge): Point[] {
  return angles(w).map((a) => {
    const top = polar(l, a, l.inner);
    const seen = Math.min(l.depth, Math.max(0, -2 * Math.sin(a) * l.inner * l.squash));
    return { x: top.x, y: top.y + seen };
  });
}

const line = (points: readonly Point[]): string => `M ${points.map((q) => p(q)).join(' L ')} Z`;

/** The outline of `w` as drawn. */
export function wedgeOutline(l: PieLayout, w: Wedge): string {
  if (l.depth === 0) return segment(l, w, l.inner, l.r);
  const outer = outerEdge(l, w, l.r);
  if (isWhole(w)) {
    return l.inner > 0 ? `${line(outer)} ${line(innerEdge(l, w).reverse())}` : line(outer);
  }
  const inner = l.inner > 0 ? innerEdge(l, w).reverse() : [{ x: l.cx, y: l.cy }];
  const [r0, r1] = [polar(l, w.a0, l.r), polar(l, w.a1, l.r)];
  const [i0, i1] = [polar(l, w.a0, l.inner), polar(l, w.a1, l.inner)];
  return line([i0, r0, ...outer, r1, i1, ...inner]);
}

/** How far a lit wedge's rim stands out of the pie (CSS px): inside its margin, short of a scale. */
const lift = (l: PieLayout): number => (l.style === 'dial' ? 3 : l.style === '3d' ? 4 : 5);

/** The rim of a lit wedge: a band along its outer edge, out of the pie. */
export function rimOutline(l: PieLayout, w: Wedge): string {
  if (l.depth === 0) return segment(l, w, Math.max(0, l.r - 1), l.r + lift(l));
  return line([...outerEdge(l, w, l.r + lift(l)), ...outerEdge(l, w, l.r).reverse()]);
}
