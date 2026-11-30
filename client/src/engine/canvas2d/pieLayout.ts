/**
 * The pie's geometry (T22-004, #175): every engine and the wedges' DOM layer
 * (`charts/PieWedges.tsx`) lay a pie out with it, so a hit path covers its wedge exactly. No CSS
 * modules, so the e2e specs can read it.
 */
import { formatValue, type Unit } from '../../i18n/format';
import { t } from '../../i18n/t';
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

/**
 * The whole of a pie's parts, kept so no finite parts overflow it: `max` is the largest positive
 * part and `sum` the parts' sum each divided by `max` first (so `sum` ≤ the part count). A part's
 * share is `(v / max) / sum`; [1e308, 1e308] is two halves, not two zero wedges of an infinite total.
 */
export interface PieWhole {
  readonly max: number;
  readonly sum: number;
}

const positive = (v: number): boolean => Number.isFinite(v) && v > 0;

/** The whole of `values`; non-positive and non-finite values take no share. */
export function pieWhole(values: Iterable<number>): PieWhole {
  const list = [...values].filter(positive);
  const max = list.reduce((a, b) => (b > a ? b : a), 0);
  const sum = max > 0 ? list.reduce((a, b) => a + b / max, 0) : 0;
  return { max, sum };
}

/** `v`'s share of `whole`, in [0, 1]: divided before anything is multiplied. */
export function pieShare(v: number, whole: PieWhole): number {
  return positive(v) && whole.sum > 0 ? v / whole.max / whole.sum : 0;
}

/** Each value's share of their whole; all 0 when nothing is positive. */
export function pieShares(values: readonly number[]): number[] {
  const whole = pieWhole(values);
  return values.map((v) => pieShare(v, whole));
}

/** The parts under `rows`: a row's own value, or each member's of the `other (n)` aggregate. */
function partsOf(row: CategoryRow): readonly number[] {
  return row.members === null ? [row.value] : row.members.map((m) => m.value);
}

/** The whole of `rows` over their parts, so an aggregate never adds its members up first. */
export function pieRowWhole(rows: readonly CategoryRow[]): PieWhole {
  return pieWhole(rows.flatMap(partsOf));
}

/** `row`'s share of `whole`: its value's, or the sum of its members' shares. */
export function pieRowShare(row: CategoryRow, whole: PieWhole): number {
  return partsOf(row).reduce((a, v) => a + pieShare(v, whole), 0);
}

/** Each row's share of their whole (`pieRowShare`). */
export function pieRowShares(rows: readonly CategoryRow[]): number[] {
  const whole = pieRowWhole(rows);
  return rows.map((x) => pieRowShare(x, whole));
}

/**
 * The sum of finite `values` ≥ 0 without overflowing on the way: scaled by the largest. When the
 * true sum is past the largest double, `value` is that largest part and `atLeast` is true.
 */
export function pieSum(values: readonly number[]): { value: number; atLeast: boolean } {
  const w = pieWhole(values);
  if (w.sum === 0) return { value: 0, atLeast: false };
  const value = w.max * w.sum;
  return Number.isFinite(value) ? { value, atLeast: false } : { value: w.max, atLeast: true };
}

/** A wedge's value as text: an aggregate whose sum overflows reads `≥ ‹its largest member›`. */
export function pieValueText(row: CategoryRow, unit: Unit): string {
  const text = formatValue(row.value, unit);
  if (row.members === null || !pieSum(row.members.map((m) => m.value)).atLeast) return text;
  return t('pie.atLeast', { value: text });
}

/** The parts' total as text: `≥ ‹the largest part›` when it overflows. */
export function pieTotalText(rows: readonly CategoryRow[], unit: Unit): string {
  const s = pieSum(rows.flatMap(partsOf));
  const text = formatValue(s.value, unit);
  return s.atLeast ? t('pie.atLeast', { value: text }) : text;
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
  const whole = pieRowWhole(rows);
  let at = -Math.PI / 2;
  let part = 0;
  const wedges = rows.map((x): Wedge => {
    const share = pieRowShare(x, whole);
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
