/**
 * The pie's geometry (T22-004, #175): every engine and the wedges' DOM layer
 * (`charts/PieWedges.tsx`) lay a pie out with it, so a hit path covers its wedge exactly. No CSS
 * modules, so the e2e specs can read it.
 */
import { formatField } from '../../vis/fieldFormat';
import { t } from '../../i18n/t';
import { space } from '../../styles/tokens';
import type { CategoryRow } from '../../data/frames';
import type { FieldFormat, PieStyle } from '../api';
import { CATEGORY_PATTERNS, OTHER_PATTERN } from '../patterns';

/** A drawn wedge: its row's key, its angles (radians, clockwise from 12 o'clock) and its pattern. */
export interface Wedge {
  readonly key: string;
  readonly a0: number;
  readonly a1: number;
  readonly pattern: string;
}

export interface PieLayout {
  readonly style: PieStyle;
  readonly cx: number;
  /** The centre of the top face. */
  readonly cy: number;
  /** The outer radius, CSS px. */
  readonly r: number;
  /** The donut's hole, else 0. */
  readonly inner: number;
  /** The radius the total may take in the hole; 0 without a hole, and in `3d`. */
  readonly room: number;
  /** The top's height over its width: 1, less when `3d` is seen from above. */
  readonly squash: number;
  /** The height of what shows under the top, CSS px: the wall of `3d`, the edge of `raised`; else 0. */
  readonly depth: number;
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

/** The key of the aggregate `other (n)` (T22-004); the total takes its format. */
export const OTHER_PIE_KEY = 'other:pie';

/** A wedge's value as text: an aggregate whose sum overflows reads `≥ ‹its largest member›`. */
export function pieValueText(row: CategoryRow, format: FieldFormat): string {
  const text = formatField(row.value, format);
  if (row.members === null || !pieSum(row.members.map((m) => m.value)).atLeast) return text;
  return t('pie.atLeast', { value: text });
}

/** The parts' total as text: `≥ ‹the largest part›` when it overflows. */
export function pieTotalText(rows: readonly CategoryRow[], format: FieldFormat): string {
  const s = pieSum(rows.flatMap(partsOf));
  const text = formatField(s.value, format);
  return s.atLeast ? t('pie.atLeast', { value: text }) : text;
}

/** Each style's hole as a share of its radius (T22 §4.2). */
const HOLE: Readonly<Record<PieStyle, number>> = {
  clean: 0.62,
  dial: 0.42,
  raised: 0.58,
  '3d': 0.54,
};
/** `3d` is seen from above: its height over its width, and its wall as a share of the radius. */
const SQUASH = 0.62;
const WALL = 0.24;
/** A dial's scale takes this much of the radius (CSS px); a smaller dial has no scale. */
const SCALE_PX = 12;
const SCALE_MIN_R = 56;
/** A raised ring's edge and shadow at full size, CSS px. */
export const RAISED = { edge: 6, blur: 12, drop: 6 } as const;

/** The radius a pie may take in a `w` × `h` cell: half the smaller side less `space-2`, whole px. */
export function pieRadius(w: number, h: number): number {
  return Math.max(0, Math.floor(Math.min(w, h) / 2) - space['2']);
}

/** The drawn radius of `style` where a pie may take `room` (`pieRadius`). */
function styleRadius(room: number, style: PieStyle): number {
  switch (style) {
    case 'clean':
      return room;
    case 'dial':
      return room >= SCALE_MIN_R ? room - SCALE_PX : room;
    case 'raised':
      return room * 0.92;
    case '3d':
      return Math.min(room * 1.04, room + space['1']);
  }
}

/**
 * The radius an arc's shortest look has: a wedge under 6 px on it joins `other (n)` (T22-004). A
 * tilted ring's arcs are shorter at its sides, so `3d` counts them there, wherever the wedge lies.
 */
export function pieArcRadius(w: number, h: number, style: PieStyle): number {
  return styleRadius(pieRadius(w, h), style) * (style === '3d' ? SQUASH : 1);
}

/** Whether a dial of this cell has room for its scale, in width and in height. */
export function dialScale(l: PieLayout): boolean {
  return (
    l.style === 'dial' &&
    l.r >= SCALE_MIN_R - SCALE_PX &&
    Math.min(l.cx, l.cy) - l.r >= SCALE_PX + space['1']
  );
}

/** How large a raised ring's edge and shadow are: whole from a radius of 110 px, less below. */
export function raisedScale(r: number): number {
  return Math.min(1, r / 110);
}

/**
 * The wedges of `rows` in a `w` × `h` cell: in draw order from 12 o'clock clockwise, each spanning
 * its share of the total; row i takes `CATEGORY_PATTERNS[i]` and the `other (n)` aggregate
 * `OTHER_PATTERN` (never `solid` or `hatch`, T22-004). The pie stands in the middle of the cell with
 * what its style adds: the wall of `3d`, the shadow of `raised`.
 */
export function pieLayout(
  rows: readonly CategoryRow[],
  w: number,
  h: number,
  donut: boolean,
  style: PieStyle = 'dial',
): PieLayout {
  const room = pieRadius(w, h);
  const r = styleRadius(room, style);
  const wall = style === '3d' ? r * WALL : 0;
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
  let cy = h / 2 - wall / 2;
  if (style === 'raised') {
    // The edge and the shadow under the ring stay in the cell.
    const under = (RAISED.edge + RAISED.blur + RAISED.drop) * raisedScale(r);
    cy = Math.min(cy, h / 2 + room + space['2'] - r - under);
  }
  const inner = donut ? r * HOLE[style] : 0;
  return {
    style,
    cx: w / 2,
    cy,
    r,
    inner,
    // A dial's light fades before its hole's edge, so its total may be larger than the hole.
    room: !donut || style === '3d' ? 0 : style === 'dial' ? r * 0.6 : inner,
    squash: style === '3d' ? SQUASH : 1,
    depth: style === 'raised' ? RAISED.edge * raisedScale(r) : wall,
    wedges,
  };
}

/** The point at angle `a` and radius `rad` on the top face. */
export function polar(l: PieLayout, a: number, rad: number): { x: number; y: number } {
  return { x: l.cx + rad * Math.cos(a), y: l.cy + rad * l.squash * Math.sin(a) };
}
