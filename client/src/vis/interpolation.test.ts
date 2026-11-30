/**
 * unit:style-geometry, interpolation and missing data (#407; T27 §10 S1, T27-002): the step corners
 * of `stepAfter` and `stepBefore`, the monotone smooth curve (never past a local extreme, straight
 * under 4 px), `connect` below a span, `zero`, and `gapAboveMs`; on a line's path and on a fill's
 * band joins.
 */
import { describe, expect, it } from 'vitest';
import type { LineStyle } from '../engine/api';
import { seriesPath, type Pt } from './drawStyle';
import {
  interpolateJoins,
  interpolatePieces,
  missingData,
  smoothSteps,
  smoothTangents,
  transformsMissing,
  zeroNulls,
  type BandJoin,
} from './interpolation';
import { resolveStyle, stackedOf } from './style';

const f64 = (a: readonly number[]): Float64Array => Float64Array.from(a);
const arr = (a: Float64Array | null | undefined): number[] => Array.from(a ?? []);
const MIN = 60_000;
/** 0, 10, 0, 10 at 1 min: 1 CSS px per second, values 0–10 on rows 10–0. */
const TS = f64([0, MIN, 2 * MIN, 3 * MIN]);
const VS = f64([0, 10, 0, 10]);
const W = { fromMs: 0, toMs: 240_000 };
const PLOT = { x: 0, y: 0, width: 240, height: 10 };
const D = { min: 0, max: 10 };
const path = (): readonly (readonly Pt[])[] => seriesPath(TS, VS, W, PLOT, D).pieces;

describe('interpolation of a line path (T27-002, S1)', () => {
  it('linear is the path itself', () => {
    const p = path();
    expect(interpolatePieces(p, 'linear')).toBe(p);
  });

  it('stepAfter holds each value to the next sample', () => {
    expect(interpolatePieces(path(), 'stepAfter')).toEqual([
      [
        [0.5, 10],
        [60.5, 10],
        [60.5, 0],
        [120.5, 0],
        [120.5, 10],
        [180.5, 10],
        [180.5, 0],
      ],
    ]);
  });

  it('stepBefore holds the next value from the previous sample (mirrored)', () => {
    expect(interpolatePieces(path(), 'stepBefore')).toEqual([
      [
        [0.5, 10],
        [0.5, 0],
        [60.5, 0],
        [60.5, 10],
        [120.5, 10],
        [120.5, 0],
        [180.5, 0],
      ],
    ]);
  });

  it('smooth passes every sample, never past a local extreme: its max is 10 exactly', () => {
    const [piece] = interpolatePieces(path(), 'smooth');
    expect(piece).toBeDefined();
    const ys = (piece ?? []).map((p) => p[1]);
    // Rows: value 10 is row 0, value 0 row 10.
    expect(Math.min(...ys)).toBe(0);
    expect(Math.max(...ys)).toBe(10);
    // A curve: 30 steps of 2 px per 60 px join.
    expect(piece?.length).toBe(1 + 3 * 30);
    for (const s of [0.5, 60.5, 120.5, 180.5]) {
      expect(piece?.some((p) => p[0] === s)).toBe(true);
    }
    // Between 0 and 10 the curve rises monotonically (rows fall).
    const rising = (piece ?? []).filter((p) => p[0] >= 0.5 && p[0] <= 60.5).map((p) => p[1]);
    expect(rising.every((y, k) => k === 0 || y <= (rising[k - 1] ?? Infinity))).toBe(true);
    expect(rising.some((y) => y > 0 && y < 10)).toBe(true);
  });

  it('smooth joins under 4 px straight; a column capsule stays vertical', () => {
    const narrow = [
      [
        [0, 10],
        [3, 0],
        [6, 10],
      ] as Pt[],
    ];
    expect(interpolatePieces(narrow, 'smooth')).toEqual(narrow);
    expect(smoothSteps(3.99)).toBe(1);
    expect(smoothSteps(4)).toBe(2);
    expect(smoothSteps(1000)).toBe(64);
    const capsule: Pt[] = [
      [0, 10],
      [20, 5],
      [20, 0],
      [40, 10],
    ];
    const [out] = interpolatePieces([capsule], 'smooth');
    // The capsule's two vertices stay, joined straight up.
    const k = (out ?? []).findIndex((p) => p[0] === 20 && p[1] === 5);
    expect(out?.[k + 1]).toEqual([20, 0]);
  });

  it('steps keep a lone sample and a capsule as they are', () => {
    const lone = [[[5, 5]] as Pt[]];
    expect(interpolatePieces(lone, 'stepAfter')).toEqual(lone);
    expect(
      interpolatePieces(
        [
          [
            [1, 1],
            [1, 9],
          ],
        ],
        'stepBefore',
      ),
    ).toEqual([
      [
        [1, 1],
        [1, 9],
      ],
    ]);
  });
});

describe('smooth tangents (Fritsch–Carlson)', () => {
  it('a shared vertex takes the mean secant, 0 at a local extreme; ends their secant', () => {
    const segs = [
      { x0: 0, y0: 0, x1: 1, y1: 1 },
      { x0: 1, y0: 1, x1: 2, y1: 3 },
      { x0: 2, y0: 3, x1: 3, y1: 2 },
    ];
    const { m0, m1 } = smoothTangents(segs, [false, true, true]);
    expect(arr(m0)).toEqual([1, 1.5, 0]);
    expect(arr(m1)).toEqual([1.5, 0, -1]);
  });

  it('scales a steep pair into the circle of radius 3', () => {
    // Secants 1 then 100: the mean 50.5 is 50.5 × the first secant, cut to α² + β² = 9.
    const { m0, m1 } = smoothTangents(
      [
        { x0: 0, y0: 0, x1: 1, y1: 1 },
        { x0: 1, y0: 1, x1: 2, y1: 101 },
      ],
      [false, true],
    );
    const a = (m0[0] ?? 0) / 1;
    const b = (m1[0] ?? 0) / 1;
    expect(a * a + b * b).toBeCloseTo(9, 9);
    expect(m0[1]).toBe(m1[0]);
  });
});

describe('interpolation of a fill band (T27-002, T27-003)', () => {
  const joins: BandJoin[] = [
    { x0: 0, x1: 60, t0: 10, t1: 0, b0: 10, b1: 10 },
    { x0: 60, x1: 120, t0: 0, t1: 10, b0: 10, b1: 10 },
  ];
  it('stepAfter holds the start of each join; stepBefore its end', () => {
    expect(interpolateJoins(joins, 'stepAfter')).toEqual([
      { x0: 0, x1: 60, t0: 10, t1: 10, b0: 10, b1: 10 },
      { x0: 60, x1: 120, t0: 0, t1: 0, b0: 10, b1: 10 },
    ]);
    expect(interpolateJoins(joins, 'stepBefore')).toEqual([
      { x0: 0, x1: 60, t0: 0, t1: 0, b0: 10, b1: 10 },
      { x0: 60, x1: 120, t0: 10, t1: 10, b0: 10, b1: 10 },
    ]);
  });

  it('smooth cuts each join into its curve and keeps the top within the samples', () => {
    const out = interpolateJoins(joins, 'smooth');
    expect(out).toHaveLength(60);
    expect(out[0]?.x0).toBe(0);
    expect(out.at(-1)?.x1).toBe(120);
    expect(out.every((j) => j.t1 >= 0 && j.t1 <= 10)).toBe(true);
    // Contiguous: each step starts where the last ended.
    expect(out.every((j, k) => k === 0 || j.x0 === out[k - 1]?.x1)).toBe(true);
  });
});

describe('missing data (T27-002, S1)', () => {
  const S = 1000;
  it('connect bridges a NaN run under connectBelowMs, not one over it', () => {
    // A 30 s run (samples at 0 and 30 s around it) and a 90 s one (60 s and 150 s).
    const ts = f64([0, 10 * S, 20 * S, 30 * S, 60 * S, 90 * S, 120 * S, 150 * S]);
    const vs = f64([1, NaN, NaN, 2, 3, NaN, NaN, 4]);
    const out = missingData(ts, vs, null, vs, { mode: 'connect', belowMs: 60_000 }, null);
    expect(arr(out.ts)).toEqual([0, 30 * S, 60 * S, 90 * S, 120 * S, 150 * S]);
    expect(arr(out.top)).toEqual([1, 2, 3, NaN, NaN, 4]);
    // Always: both bridged; a leading or trailing run joins nothing and stays.
    const always = missingData(ts, vs, null, vs, { mode: 'connect', belowMs: null }, null);
    expect(arr(always.top)).toEqual([1, 2, 3, 4]);
    const edges = f64([NaN, 1, NaN]);
    const e = missingData(
      f64([0, 1, 2]),
      edges,
      null,
      edges,
      { mode: 'connect', belowMs: null },
      null,
    );
    expect(arr(e.top)).toEqual([NaN, 1, NaN]);
  });

  it('zero draws a NaN as 0', () => {
    expect(arr(zeroNulls(f64([1, NaN, Infinity, 2])))).toEqual([1, 0, 0, 2]);
  });

  it('gapAboveMs 120 000 breaks a 3 min join, as a NaN, not a 2 min one', () => {
    const ts = f64([0, 2 * MIN, 5 * MIN]);
    const vs = f64([1, 2, 3]);
    const out = missingData(ts, vs, null, vs, { mode: 'gap' }, 120_000);
    expect(arr(out.ts)).toEqual([0, 2 * MIN, 3.5 * MIN, 5 * MIN]);
    expect(arr(out.top)).toEqual([1, 2, NaN, 3]);
    expect(arr(out.raw)).toEqual([1, 2, NaN, 3]);
    // A break over a stacked base breaks the base too.
    const b = missingData(ts, vs, f64([0, 0, 0]), vs, { mode: 'gap' }, 120_000);
    expect(arr(b.base)).toEqual([0, 0, NaN, 0]);
  });

  it('nothing to change returns the input', () => {
    const ts = f64([0, 1]);
    const vs = f64([1, 2]);
    const out = missingData(ts, vs, null, vs, { mode: 'connect', belowMs: null }, 10);
    expect(out.ts).toBe(ts);
    expect(out.top).toBe(vs);
  });
});

describe('missing data on the series as drawn (stackedOf)', () => {
  const BASE: LineStyle = { fill: 'auto', stack: null };
  const one = (vs: number[]) => [
    {
      key: '0000000000000001',
      labels: {},
      timestamps: f64(vs.map((_, k) => k * MIN)),
      values: f64(vs),
    },
  ];

  it('zero draws 0 and keeps the raw NaN for the tooltip', () => {
    const st = stackedOf(one([1, NaN, 3]), { ...BASE, nulls: { mode: 'zero' } });
    expect(arr(st.series[0]?.values)).toEqual([1, 0, 3]);
    expect(arr(st.raw[0])).toEqual([1, NaN, 3]);
  });

  it('connect and break-above apply after the stack, base and raw kept parallel', () => {
    const s = [
      ...one([1, NaN, 3]),
      {
        key: '0000000000000002',
        labels: {},
        timestamps: f64([0, MIN, 2 * MIN]),
        values: f64([10, 10, 10]),
      },
    ];
    const st = stackedOf(s, {
      ...BASE,
      stack: { mode: 'normal', group: 'A' },
      nulls: { mode: 'connect', belowMs: null },
    });
    expect(arr(st.series[0]?.timestamps)).toEqual([0, 2 * MIN]);
    expect(arr(st.series[0]?.values)).toEqual([1, 3]);
    expect(arr(st.series[1]?.values)).toEqual([11, 10, 13]);
    expect(arr(st.bases[1])).toEqual([1, 0, 3]);
    const g = stackedOf(one([1, 2]), { ...BASE, gapAboveMs: 30_000 });
    expect(arr(g.series[0]?.values)).toEqual([1, NaN, 2]);
    expect(arr(g.raw[0])).toEqual([1, NaN, 2]);
  });

  it('a gap style keeps the series as they are', () => {
    const s = one([1, NaN, 3]);
    expect(stackedOf(s, BASE).series).toBe(s);
    expect(transformsMissing(BASE)).toBe(false);
    expect(transformsMissing({ ...BASE, gapAboveMs: 5 })).toBe(true);
  });
});

describe('resolveStyle: interpolation and missing data (T27 §6)', () => {
  it('reads lineInterpolation, nulls, connectBelowMs and gapAboveMs', () => {
    const s = resolveStyle({
      lineInterpolation: 'stepAfter',
      nulls: 'connect',
      connectBelowMs: 60_000,
      gapAboveMs: 300_000,
    });
    expect(s.interpolation).toBe('stepAfter');
    expect(s.nulls).toEqual({ mode: 'connect', belowMs: 60_000 });
    expect(s.gapAboveMs).toBe(300_000);
    expect(resolveStyle({ nulls: 'connect' }).nulls).toEqual({ mode: 'connect', belowMs: null });
    expect(resolveStyle({ nulls: 'zero' }).nulls).toEqual({ mode: 'zero' });
    // The defaults are absent: today's picture.
    const d = resolveStyle({ nulls: 'gap', lineInterpolation: 'linear' });
    expect(d.interpolation).toBeUndefined();
    expect(d.nulls).toBeUndefined();
  });
});
