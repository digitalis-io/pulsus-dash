/**
 * The pie's geometry (T22-004, #175): every engine and the wedges' DOM layer
 * (`charts/PieWedges.tsx`) lay a pie out with it, so a hit path covers its wedge exactly. No CSS
 * modules, so the e2e specs can read it.
 */
import { space } from '../../styles/tokens';
import type { CategoryRow } from '../../data/frames';
import { CATEGORY_PATTERNS, OTHER_PATTERN } from '../patterns';

/** A drawn wedge: its row's key, its angles (radians, clockwise from 12 o'clock) and its pattern. */
export interface Wedge {
  readonly key: string;
  readonly a0: number;
  readonly a1: number;
  readonly pattern: string;
}

export interface PieLayout {
  readonly cx: number;
  readonly cy: number;
  /** The outer radius, CSS px. */
  readonly r: number;
  /** The donut's hole (60 % of `r`), else 0. */
  readonly inner: number;
  readonly wedges: readonly Wedge[];
}

/** Stub (tests first, review r1). */
export function pieShares(values: readonly number[]): number[] {
  const total = values.reduce((a, b) => a + (b > 0 ? b : 0), 0);
  return values.map((v) => (total > 0 && v > 0 ? v / total : 0));
}

/** The donut's hole as a share of the radius. */
export const DONUT_HOLE = 0.6;

/** The radius of a pie in a `w` × `h` cell: half the smaller side less `space-2`, whole px. */
export function pieRadius(w: number, h: number): number {
  return Math.max(0, Math.floor(Math.min(w, h) / 2) - space['2']);
}

/**
 * The wedges of `rows` in a `w` × `h` cell, centred: in draw order from 12 o'clock clockwise, each
 * spanning its share of the total; row i takes `CATEGORY_PATTERNS[i]` and the `other (n)` aggregate
 * `OTHER_PATTERN` (never `solid` or `hatch`, T22-004).
 */
export function pieLayout(
  rows: readonly CategoryRow[],
  w: number,
  h: number,
  donut: boolean,
): PieLayout {
  const r = pieRadius(w, h);
  const total = rows.reduce((sum, x) => sum + (x.value > 0 ? x.value : 0), 0);
  let at = -Math.PI / 2;
  let part = 0;
  const wedges = rows.map((x): Wedge => {
    const share = total > 0 && x.value > 0 ? x.value / total : 0;
    const a0 = at;
    at += 2 * Math.PI * share;
    const pattern =
      x.members !== null ? OTHER_PATTERN : (CATEGORY_PATTERNS[part++] ?? OTHER_PATTERN);
    return { key: x.key, a0, a1: at, pattern };
  });
  return { cx: w / 2, cy: h / 2, r, inner: donut ? Math.round(r * DONUT_HOLE) : 0, wedges };
}

/** The point at angle `a` and radius `rad` about the centre. */
export function polar(l: PieLayout, a: number, rad: number): { x: number; y: number } {
  return { x: l.cx + rad * Math.cos(a), y: l.cy + rad * Math.sin(a) };
}

/** The index of the wedge under (x, y), or null outside the ring. */
export function wedgeAt(l: PieLayout, x: number, y: number): number | null {
  const dx = x - l.cx;
  const dy = y - l.cy;
  const d = Math.hypot(dx, dy);
  if (d > l.r || d < l.inner) return null;
  let a = Math.atan2(dy, dx);
  if (a < -Math.PI / 2) a += 2 * Math.PI;
  const i = l.wedges.findIndex((w) => a >= w.a0 && a < w.a1);
  return i < 0 ? null : i;
}
