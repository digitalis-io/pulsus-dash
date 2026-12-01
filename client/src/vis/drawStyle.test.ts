/**
 * unit:style-geometry (#406; T27 §10 S3, T27-001, T27-005): the draw styles' geometry — the path of
 * a series (each column's first, extremes and last in time order, broken at NaN, joined past the
 * edges), dashes continuous across columns, dots, points `auto` by the drawn spacing, bars by
 * alignment from the floor or the stacked base, and the negative-Y transform with raw values kept.
 */
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../data/frames';
import type { LineStyle } from '../engine/api';
import {
  autoPointsShown,
  barFloor,
  barRects,
  dashRuns,
  dotCentres,
  dotPeriod,
  drawOf,
  loneCentres,
  replacesStroke,
  seriesPath,
  showsPoints,
  strokeOf,
  type Pt,
} from './drawStyle';
import { resolveStyle, stackedOf } from './style';

const f64 = (a: readonly number[]): Float64Array => Float64Array.from(a);
/** 100 columns over 0–100 ms; values 0–100 on rows 100–0. */
const W = { fromMs: 0, toMs: 100 };
const PLOT = { x: 0, y: 0, width: 100, height: 100 };
const D = { min: 0, max: 100 };
const BASE: LineStyle = { fill: 'auto', stack: null };
/** Rounded to 1e-9, so a test reads the geometry, not the last bit of f64. */
const r9 = (x: unknown): unknown =>
  typeof x === 'number'
    ? Math.round(x * 1e9) / 1e9
    : Array.isArray(x)
      ? x.map(r9)
      : x !== null && typeof x === 'object'
        ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, r9(v)]))
        : x;

describe('seriesPath (T27-001)', () => {
  it('a sparse series: one vertex per sample at its column centre', () => {
    const p = seriesPath(f64([10, 20, 30]), f64([50, 60, 40]), W, PLOT, D);
    expect(r9(p.pieces)).toEqual([
      [
        [10.5, 50],
        [20.5, 40],
        [30.5, 60],
      ],
    ]);
    expect(p.points).toHaveLength(3);
    expect(p.count).toBe(3);
    expect(p.spanPx).toBe(20);
  });

  it('a dense column keeps its first, extremes and last in time order', () => {
    // Four samples in column 10 (10.0–10.9 ms): first 50, max 90, min 10, last 40.
    const p = seriesPath(f64([10, 10.2, 10.5, 10.8]), f64([50, 90, 10, 40]), W, PLOT, D);
    expect(r9(p.pieces)).toEqual([
      [
        [10.5, 50],
        [10.5, 10],
        [10.5, 90],
        [10.5, 60],
      ],
    ]);
  });

  it('breaks at a NaN; a lone sample is a piece of one vertex', () => {
    const p = seriesPath(f64([10, 20, 30, 40, 50]), f64([10, 20, NaN, 30, NaN]), W, PLOT, D);
    expect(p.pieces.map((x) => x.length)).toEqual([2, 1]);
    expect(loneCentres(p.pieces)).toEqual([[40.5, 70]]);
  });

  it('joins on to the samples past each edge, unsnapped', () => {
    const p = seriesPath(f64([-10, 50, 110]), f64([0, 50, 100]), W, PLOT, D);
    expect(r9(p.pieces)).toEqual([
      [
        [-10, 100],
        [50.5, 50],
        [110, 0],
      ],
    ]);
    // The edge samples are not points.
    expect(p.points).toEqual([[50.5, 50]]);
  });
});

describe('dashes and dots (T27-001)', () => {
  it('dash [8, 4] is continuous across a column boundary', () => {
    // A horizontal line over 3 columns of 10 px each: the pattern runs on over the vertices.
    const piece: Pt[] = [
      [0, 50],
      [10, 50],
      [20, 50],
      [30, 50],
    ];
    const runs = dashRuns([piece], 8, 4);
    expect(runs).toEqual([
      [
        [0, 50],
        [8, 50],
      ],
      [
        [12, 50],
        [20, 50],
      ],
      [
        [24, 50],
        [30, 50],
      ],
    ]);
  });

  it('a dash over a corner keeps the corner vertex', () => {
    const runs = dashRuns(
      [
        [
          [0, 0],
          [3, 0],
          [3, 10],
        ],
      ],
      8,
      4,
    );
    expect(runs[0]).toEqual([
      [0, 0],
      [3, 0],
      [3, 5],
    ]);
  });

  it('dots sit every 3 × width + 1', () => {
    expect(dotPeriod(2)).toBe(7);
    const c = dotCentres(
      [
        [
          [0, 0],
          [20, 0],
        ],
      ],
      2,
    );
    expect(c).toEqual([
      [0, 0],
      [7, 0],
      [14, 0],
    ]);
  });
});

describe('points (T27-001, S3)', () => {
  const at = (spacing: number) => {
    const ts = f64(Array.from({ length: 3 }, (_, k) => 10 + k * spacing));
    return seriesPath(ts, f64([1, 2, 3]), W, PLOT, D);
  };
  it('auto: on at 40 px spacing, off at 10 px (size 5: 3 × 5 + 4 = 19 px)', () => {
    expect(showsPoints('auto', at(40), 5)).toBe(true);
    expect(showsPoints('auto', at(10), 5)).toBe(false);
    expect(showsPoints('always', at(10), 5)).toBe(true);
    expect(showsPoints('never', at(40), 5)).toBe(false);
  });

  it('the allocation-free check decides as the path does', () => {
    const cases: [number[], number[]][] = [
      [
        [10, 50, 90],
        [1, 2, 3],
      ],
      [
        [10, 20, 30],
        [1, NaN, 3],
      ],
      [
        [-10, 50, 110],
        [1, 2, 3],
      ],
      [
        [10, 11, 12, 13],
        [1, 2, 3, 4],
      ],
      [[50], [1]],
      [
        [10, 60],
        [NaN, NaN],
      ],
    ];
    for (const [t, v] of cases) {
      const ts = f64(t);
      const vs = f64(v);
      expect(autoPointsShown(ts, vs, W, PLOT, 5), t.join()).toBe(
        showsPoints('auto', seriesPath(ts, vs, W, PLOT, D), 5),
      );
    }
  });
});

describe('bars (T27-001)', () => {
  const ts = f64([20, 40, 60]);
  const vs = f64([50, 100, 25]);
  it('centre: 0.8 of the step, centred, from 0', () => {
    const r = barRects(ts, vs, null, W, PLOT, D, { width: 0.8, align: 'centre' });
    expect(r9(r[0])).toEqual({ x: 12, y: 50, w: 16, h: 50 });
    expect(r).toHaveLength(3);
  });

  it('before and after', () => {
    const before = barRects(ts, vs, null, W, PLOT, D, { width: 0.5, align: 'before' });
    expect(r9(before[0])).toEqual({ x: 10, y: 50, w: 10, h: 50 });
    const after = barRects(ts, vs, null, W, PLOT, D, { width: 0.5, align: 'after' });
    expect(r9(after[0])).toEqual({ x: 20, y: 50, w: 10, h: 50 });
  });

  it('the floor is 0, or the axis minimum when 0 is outside it; a stack base wins', () => {
    expect(barFloor({ min: -10, max: 10 })).toBe(0);
    expect(barFloor({ min: 20, max: 80 })).toBe(20);
    const stacked = barRects(ts, vs, f64([25, 50, 0]), W, PLOT, D, { width: 0.8, align: 'centre' });
    expect(r9(stacked[0])).toEqual({ x: 12, y: 50, w: 16, h: 25 });
  });

  it('dense: one bar per column over its extremes', () => {
    const n = 400;
    const dts = f64(Array.from({ length: n }, (_, k) => (k * 100) / n));
    const dvs = f64(Array.from({ length: n }, (_, k) => (k % 4) * 10));
    const r = barRects(dts, dvs, null, W, PLOT, D, { width: 0.8, align: 'centre' });
    expect(r).toHaveLength(100);
    expect(r9(r[0])).toEqual({ x: 0, y: 70, w: 1, h: 30 });
  });
});

describe('the resolved draw style (T27 §6)', () => {
  it('a board panel: auto points by default, everything else today', () => {
    const s = resolveStyle(undefined);
    expect(s.points).toBe('auto');
    expect(strokeOf(s)).toEqual({ kind: 'solid', width: 1.5 });
    expect(replacesStroke(s)).toBe(false);
  });

  it('every draw key', () => {
    const s = resolveStyle({
      drawStyle: 'line',
      lineWidth: 2.5,
      lineStyle: 'dash',
      dash: [6, 3],
      showPoints: 'always',
      pointSize: 6,
      transform: 'negativeY',
      barWidth: 0.6,
      barAlignment: 'after',
    });
    expect(drawOf(s)).toEqual({
      draw: 'line',
      width: 2.5,
      dash: [6, 3],
      points: 'always',
      pointSize: 6,
      negateY: true,
      bar: { width: 0.6, align: 'after' },
    });
    expect(strokeOf(s)).toEqual({ kind: 'dash', width: 2.5, on: 6, off: 3 });
    expect(strokeOf(resolveStyle({ lineStyle: 'dash' }))).toEqual({
      kind: 'dash',
      width: 1.5,
      on: 8,
      off: 4,
    });
    expect(strokeOf(resolveStyle({ lineStyle: 'dot', lineWidth: 2 }))).toEqual({
      kind: 'dot',
      width: 2,
    });
    expect(strokeOf(resolveStyle({ lineWidth: 0 }))).toEqual({ kind: 'none' });
    expect(strokeOf(resolveStyle({ drawStyle: 'bars' }))).toEqual({ kind: 'none' });
    expect(replacesStroke(resolveStyle({ drawStyle: 'points' }))).toBe(true);
  });
});

describe('negative-Y (T27-005, S3)', () => {
  const s: SeriesFrame = {
    key: 'k',
    labels: { s: 'tx' },
    timestamps: f64([1, 2]),
    values: f64([5, NaN]),
  };
  it('draws −5 and keeps 5 for the tooltip', () => {
    const f = stackedOf([s], { ...BASE, negateY: true });
    expect(Array.from(f.series[0]?.values ?? [])).toEqual([-5, NaN]);
    expect(Array.from(f.raw[0] ?? [])).toEqual([5, NaN]);
    expect(f.bases[0]).toBeNull();
  });

  it('negates before it stacks: rx up, tx down', () => {
    const f = stackedOf([s, { ...s, key: 'j' }], {
      ...BASE,
      negateY: true,
      stack: { mode: 'normal', group: 'A' },
    });
    expect(Array.from(f.series[1]?.values ?? [])).toEqual([-10, NaN]);
    expect(Array.from(f.raw[1] ?? [])).toEqual([5, NaN]);
  });
});
