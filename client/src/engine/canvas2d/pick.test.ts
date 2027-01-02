/**
 * unit:tooltip-options (#583, T27-016): Canvas 2D's `nearest`, the row nearest the pointer's y at
 * the hovered time, on a line pointer hover only (the same rule as the click, `pickItem`). The
 * cases H1–H5 are `unit:hover-parity`'s (`engine/fixtures/hover.json`): a tie, a stack, and a
 * second axis group (each series measured on its own axis, Canvas 2D holding it mapped onto the
 * primary scale), with a right-axis series first.
 */
import { describe, expect, it } from 'vitest';
import type { FrameSummary, HoverItem, HoverRow, TimeHoverEvent } from '../api';
import type { LayerModel, PickModel } from './draw';
import { hoverAt, NEAREST_PX, nearestRow } from './pick';
import { dotOf } from './draw';
import { pickItem } from './select';

const T0 = 1_767_225_600_000;
const VIEW = { lo: T0, hi: T0 + 600_000 };
const PLOT = { x: 0, y: 0, width: 600, height: 300 };

interface In {
  readonly key: string;
  readonly t: readonly number[];
  /** As drawn on the primary axis (a stack's tops, a second group's values mapped onto it). */
  readonly v: readonly number[];
  /** The series' own values when they differ from `v`. */
  readonly raw?: readonly number[];
}

/** `n` samples `step` ms apart from `T0 + from`, each `value`. */
const flat = (key: string, n: number, step: number, value: number, from = 0, raw?: number): In => ({
  key,
  t: Array.from({ length: n }, (_, k) => T0 + from + k * step),
  v: Array.from({ length: n }, () => value),
  ...(raw === undefined ? {} : { raw: Array.from({ length: n }, () => raw) }),
});

/** A line layer model over `PLOT` and `VIEW` on a primary axis lo..hi. */
function model(series: readonly In[], lo: number, hi: number): LayerModel {
  const y = (v: number): number => PLOT.y + (1 - (v - lo) / (hi - lo)) * PLOT.height;
  const frames = series.map((s) => ({
    key: s.key,
    labels: { __name__: s.key },
    timestamps: new Float64Array(s.t),
    values: new Float64Array(s.v),
  }));
  const anyRaw = series.some((s) => s.raw !== undefined);
  const pick: PickModel = {
    kind: 'line',
    ref: frames[0]?.timestamps ?? new Float64Array(0),
    series: frames,
    ...(anyRaw ? { raw: series.map((s) => new Float64Array(s.raw ?? s.v)) } : {}),
    y,
  };
  return {
    summary: { plot: PLOT } as unknown as FrameSummary,
    pick,
    labelW: 0,
    valueDomain: { min: lo, max: hi },
    bandHeld: false,
  };
}

const yOn = (lo: number, hi: number) => (v: number) => (1 - (v - lo) / (hi - lo)) * PLOT.height;
const xOf = (t: number): number => ((t - VIEW.lo) / (VIEW.hi - VIEW.lo)) * PLOT.width;
const pointer = (m: LayerModel, x: number, y: number): TimeHoverEvent => {
  const h = hoverAt(m, VIEW, null, { x, y });
  if (h === null || h.tMs === null || 'item' in h) throw new Error('no time hover');
  return h;
};
const clicked = (m: LayerModel, x: number, y: number): string | null => {
  const item: HoverItem | null = pickItem(m, VIEW, { x, y });
  return item?.kind === 'point' ? item.key : null;
};
const keys = (h: TimeHoverEvent): string[] => h.rows.map((r) => r.key);

describe('unit:tooltip-single the one in hand', () => {
  it('a line farther away than the reach is not near; a click still takes it', () => {
    const m = model([flat('a', 11, 60_000, 10)], 0, 40);
    const at = yOn(0, 40)(10);
    expect(pointer(m, 300, at - NEAREST_PX).nearest).toBe('a');
    expect(pointer(m, 300, at - NEAREST_PX).pointY).toBe(at);
    expect(pointer(m, 300, at - NEAREST_PX - 1)).not.toHaveProperty('pointY');
    expect(pointer(m, 300, at - NEAREST_PX - 1)).not.toHaveProperty('nearest');
    expect(clicked(m, 300, at - NEAREST_PX - 1)).toBe('a');
  });

  it('of stacked bars the segment under the pointer, else the nearest within reach', () => {
    const line = model([flat('a', 10, 60_000, 10), flat('b', 10, 60_000, 20)], 0, 60);
    if (line.pick?.kind !== 'line') throw new Error('no line');
    const { ref, series, y } = line.pick;
    const pick: PickModel = {
      kind: 'bars',
      ref,
      series,
      categoryLabel: '',
      lag: 0,
      y,
      drawn: { ts: ref, at: ref, series, lastEnd: undefined },
    };
    const m = { ...line, pick };
    expect(pointer(m, 310, y(5)).nearest).toBe('a');
    expect(pointer(m, 310, y(25)).nearest).toBe('b');
    expect(pointer(m, 310, y(33)).nearest).toBe('b');
    expect(pointer(m, 310, y(55))).not.toHaveProperty('nearest');
  });

  it('the one dot: the hovered line, else the nearest; of the keyboard the host’s series', () => {
    const h: TimeHoverEvent = { source: 'pointer', tMs: 1, xCss: 0, yCss: 0, rows: [] };
    expect(dotOf({ ...h, lane: 'a', nearest: 'b' }, 'c')).toBe('a');
    expect(dotOf({ ...h, nearest: 'b' }, 'c')).toBe('b');
    expect(dotOf(h, 'c')).toBeNull();
    expect(dotOf({ ...h, source: 'keyboard' }, 'c')).toBe('c');
  });
});

describe('unit:tooltip-options hoverAt nearest', () => {
  it('hoverAt gives nearest on a line pointer', () => {
    const m = model(
      [flat('a', 11, 60_000, 10), flat('b', 11, 60_000, 30), flat('c', 11, 60_000, 20)],
      0,
      40,
    );
    const y = yOn(0, 40);
    const h = pointer(m, 300, y(27));
    expect(h.nearest).toBe('b');
    expect(h).not.toHaveProperty('lane');
    expect(clicked(m, 300, y(27))).toBe('b');
    const k = hoverAt(m, VIEW, 3, null);
    expect(k).not.toBeNull();
    expect(k).not.toHaveProperty('nearest');
  });

  it('nearestRow skips a row with no finite drawn value; a tie keeps the earlier row', () => {
    const r = (key: string, value: number, drawn?: number): HoverRow => ({
      key,
      name: key,
      colourIndex: 0,
      value,
      ...(drawn === undefined ? {} : { drawn }),
    });
    const y = yOn(0, 40);
    expect(nearestRow([r('x', NaN), r('y', 20)], y, y(0))?.key).toBe('y');
    expect(nearestRow([r('x', 5, NaN), r('y', 20)], y, y(0))?.key).toBe('y');
    expect(nearestRow([r('x', 20), r('y', 20)], y, y(20))?.key).toBe('x');
    expect(nearestRow([r('x', NaN)], y, y(0))).toBeNull();
    // A stacked row is measured at its top.
    expect(nearestRow([r('x', 10, 10), r('y', 10, 20)], y, y(20))?.key).toBe('y');
  });

  it('H1: a tie goes to the earlier series', () => {
    const m = model([flat('a', 11, 60_000, 20), flat('b', 11, 60_000, 20)], 0, 40);
    const h = pointer(m, 300, yOn(0, 40)(20));
    expect(h.nearest).toBe('a');
    expect(h.lane).toBe('a');
  });

  it('H2: a stack is measured where it is drawn', () => {
    const m = model([flat('a', 11, 60_000, 10, 0, 10), flat('b', 11, 60_000, 20, 0, 10)], 0, 40);
    const h = pointer(m, 300, yOn(0, 40)(20));
    expect(h.nearest).toBe('b');
    expect(h.rows.map((r) => r.value)).toEqual([10, 10]);
  });

  it('H3, H4: a right-axis series on its own axis', () => {
    // L = 100 on the left 0–100; R = 1 on the right 0–2, mapped onto the left as 50.
    const m = model([flat('L', 11, 60_000, 100, 0, 100), flat('R', 11, 60_000, 50, 0, 1)], 0, 100);
    const yR = yOn(0, 100)(50);
    const h = pointer(m, 300, yR);
    expect(keys(h)).toEqual(['L', 'R']);
    expect(h.lane).toBe('R');
    expect(h.nearest).toBe('R');
    expect(h.rows.map((r) => r.value)).toEqual([100, 1]);
    expect(clicked(m, 300, yR)).toBe('R');
    const below = pointer(m, 300, yR + 30);
    expect(below).not.toHaveProperty('lane');
    expect(below.nearest).toBe('R');
  });

  it('H5: a right-axis series first gives the reference times', () => {
    const m = model(
      [flat('R', 10, 60_000, 50, 30_000, 1), flat('L', 41, 15_000, 100, 0, 100)],
      0,
      100,
    );
    const yR = yOn(0, 100)(50);
    const h = pointer(m, xOf(T0 + 40_000), yR);
    expect(h.tMs).toBe(T0 + 30_000);
    expect(keys(h)).toEqual(['R', 'L']);
    expect(h.lane).toBe('R');
    expect(h.nearest).toBe('R');
    expect(clicked(m, xOf(T0 + 40_000), yR)).toBe('R');
    const below = pointer(m, xOf(T0 + 40_000), yR + 30);
    expect(below.nearest).toBe('R');
    expect(below).not.toHaveProperty('lane');
  });
});
