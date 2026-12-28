/**
 * unit:style-geometry, the bands (#405; T27-003, T27-004, ADR-0036 decisions 3 and 4): a band per
 * join from its base (or the floor) to the line, split where it crosses its base, clipped to the
 * plot, broken at gaps, run on across the plot's edges; the paints and the scheme's pieces.
 */
import { describe, expect, it } from 'vitest';
import type { PlotRect } from '../api';
import {
  bandPolygons,
  clipRect,
  fillEnd,
  fillFloor,
  fillGradient,
  fillPaint,
  hueShift,
  schemePieces,
  stepState,
  type Pt,
} from './fill';

const plot: PlotRect = { x: 10, y: 0, width: 100, height: 100 };
const w = { fromMs: 0, toMs: 100 };
const domain = { min: 0, max: 100 };
const f64 = (a: number[]): Float64Array => Float64Array.from(a);
const area = (p: readonly Pt[]): number => {
  let a = 0;
  p.forEach(([x0, y0], k) => {
    const [x1, y1] = p[(k + 1) % p.length] ?? [x0, y0];
    a += x0 * y1 - x1 * y0;
  });
  return Math.abs(a) / 2;
};
const total = (ps: readonly (readonly Pt[])[]): number => ps.reduce((s, p) => s + area(p), 0);
/** The points of `p`, rounded to 1e-9 and sorted (order-free, as a rotation may start anywhere). */
const pts = (p: readonly Pt[] | undefined): string[] =>
  (p ?? []).map(([x, y]) => `${x.toFixed(9)},${y.toFixed(9)}`).sort();

describe('bandPolygons', () => {
  it('fills from the line to the floor over each join, column centre to column centre', () => {
    // Samples at t 10 and 20 → columns 10 and 20, x 20.5 and 30.5; values 50 → y 50.
    const ps = bandPolygons(f64([10, 20]), f64([50, 50]), null, w, plot, domain);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toEqual([
      [20.5, 50],
      [30.5, 50],
      [30.5, 100],
      [20.5, 100],
    ]);
  });

  it('fills from a stacked base to its top', () => {
    const ps = bandPolygons(f64([10, 20]), f64([60, 80]), f64([20, 40]), w, plot, domain);
    expect(pts(ps[0])).toEqual(
      pts([
        [20.5, 40],
        [30.5, 20],
        [30.5, 60],
        [20.5, 80],
      ]),
    );
    expect(total(ps)).toBeCloseTo(10 * 40, 9);
  });

  it('splits a join where its top crosses its base (a change of pile)', () => {
    // Top 10 → −10 over base 0 → 0: two triangles meeting at the base.
    const d = { min: -20, max: 20 };
    const ps = bandPolygons(f64([10, 20]), f64([10, -10]), f64([0, 0]), w, plot, d);
    expect(ps).toHaveLength(2);
    expect(ps[0]?.[1]).toEqual([25.5, 50]);
    expect(total(ps)).toBeCloseTo(2 * (0.5 * 5 * 25), 9);
  });

  it('clips to the plot: above it fills from the top row, below it not at all', () => {
    const d = { min: 40, max: 80 };
    // 100 is above the plot (fills the column span from the top), 20 below (nothing).
    const above = bandPolygons(f64([10, 20]), f64([100, 100]), null, w, plot, d);
    expect(new Set(pts(above[0]))).toEqual(
      new Set(
        pts([
          [20.5, 0],
          [30.5, 0],
          [30.5, 100],
          [20.5, 100],
        ]),
      ),
    );
    expect(bandPolygons(f64([10, 20]), f64([20, 20]), null, w, plot, d)).toEqual([]);
    for (const p of bandPolygons(f64([10, 20, 30]), f64([20, 100, 60]), null, w, plot, d)) {
      for (const [x, y] of p) {
        expect(x).toBeGreaterThanOrEqual(plot.x);
        expect(x).toBeLessThanOrEqual(plot.x + plot.width);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(100);
      }
    }
  });

  it('breaks where a NaN precedes a column’s first sample; a NaN base is a gap too', () => {
    expect(bandPolygons(f64([10, 15, 20]), f64([50, NaN, 50]), null, w, plot, domain)).toEqual([]);
    expect(
      bandPolygons(f64([10, 20, 30]), f64([50, 50, 50]), f64([0, NaN, 0]), w, plot, domain),
    ).toEqual([]);
    // Two samples in one column: one join out of it from its last sample.
    const ps = bandPolygons(f64([10, 10.5, 20]), f64([50, 30, 30]), null, w, plot, domain);
    expect(ps).toHaveLength(1);
    expect(ps[0]?.[0]).toEqual([20.5, 70]);
  });

  it('runs on to the plot edges with the line’s edge joins', () => {
    // −10 and 110 lie outside the window: the joins into and out of the plot are clipped at its
    // left and right edges.
    const ps = bandPolygons(f64([-10, 50, 110]), f64([50, 50, 50]), null, w, plot, domain);
    const xs = ps.flatMap((p) => p.map(([x]) => x));
    expect(Math.min(...xs)).toBe(plot.x);
    expect(Math.max(...xs)).toBe(plot.x + plot.width);
    expect(total(ps)).toBeCloseTo(100 * 50, 9);
  });
});

describe('clipRect', () => {
  it('cuts a polygon to the rectangle', () => {
    const p = clipRect(
      [
        [0, 0],
        [200, 0],
        [200, 200],
        [0, 200],
      ],
      plot,
    );
    expect(area(p)).toBeCloseTo(100 * 100, 9);
  });
});

describe('paints (T27-003)', () => {
  it('none is flat, opacity fades to 0 at the floor, hue turns ±12°', () => {
    expect(fillPaint({ opacity: 40, gradient: 'none' }, '#3366CC', 1)).toEqual({
      top: { colour: '#3366CC', alpha: 0.4 },
      bottom: { colour: '#3366CC', alpha: 0.4 },
    });
    expect(fillPaint({ opacity: 50, gradient: 'opacity' }, '#3366CC', 0.5)).toEqual({
      top: { colour: '#3366CC', alpha: 0.25 },
      bottom: { colour: '#3366CC', alpha: 0 },
    });
    const hue = fillPaint({ opacity: 30, gradient: 'hue' }, '#3366CC', 1);
    expect(hue.top.colour).toBe(hueShift('#3366CC', 12));
    expect(hue.bottom.colour).toBe(hueShift('#3366CC', -12));
    expect(hue.top.colour).not.toBe(hue.bottom.colour);
  });

  it('a hue turn of 0 keeps the colour', () => {
    for (const c of ['#3366CC', '#E15759', '#59A14F', '#000000', '#FFFFFF']) {
      expect(hueShift(c, 0)).toBe(c);
    }
  });
});

describe('scheme (T27-003)', () => {
  const lines = [
    { value: 80, state: 'watch', label: '' },
    { value: 95, state: 'failing', label: '' },
  ] as const;

  it('the step state of a value, by direction', () => {
    expect(stepState(lines, 'above', 50)).toBeNull();
    expect(stepState(lines, 'above', 85)).toBe('watch');
    expect(stepState(lines, 'above', 99)).toBe('failing');
    expect(stepState(lines, 'below', 85)).toBe('failing');
  });

  it('cuts the bands at the threshold rows and tags each piece', () => {
    const ps = bandPolygons(f64([10, 20]), f64([100, 100]), null, w, plot, domain);
    const pieces = schemePieces(ps, lines, 'above', plot, domain);
    expect(pieces.map((p) => p.state)).toEqual(['failing', 'watch', null]);
    const areas = pieces.map((p) => area(p.poly));
    [50, 150, 800].forEach((a, k) => {
      expect(areas[k]).toBeCloseTo(a, 9);
    });
  });
});

describe('where the fill of an unstacked series ends (T27-003, #888)', () => {
  it('at zero, or at the end of the axis nearest to it', () => {
    const row = (min: number, max: number, linear = true): number =>
      fillFloor(fillEnd({ min, max }, linear), plot, { min, max });
    expect(row(-50, 50)).toBe(50);
    expect([row(0, 100), row(20, 80)]).toEqual([100, 100]);
    expect([row(-80, 0), row(-80, -20)]).toEqual([0, 0]);
    // A logarithm has no zero: its axis is filled as before.
    expect(row(-2, 3, false)).toBe(100);
  });

  it('a line on each side of zero has a lobe on each side', () => {
    const d = { min: -50, max: 50 };
    const ps = bandPolygons(f64([10, 20]), f64([40, -40]), null, w, plot, d, 'linear', 50);
    expect(ps).toHaveLength(2);
    expect(total(ps)).toBeCloseTo(2 * ((5 * 40) / 2), 9);
  });

  it('its paint is the same above and below', () => {
    const calls: unknown[] = [];
    const ctx = {
      createLinearGradient: (...at: number[]) => {
        calls.push(at);
        return { addColorStop: (...stop: unknown[]) => calls.push(stop) };
      },
    } as unknown as Parameters<typeof fillGradient>[0];
    fillGradient(ctx, plot, 100, 'top', 'low');
    expect(calls.splice(0)).toEqual([
      [0, 0, 0, 100],
      [0, 'top'],
      [1, 'low'],
    ]);
    fillGradient(ctx, plot, 30, 'top', 'low');
    expect(calls).toEqual([
      [0, -40, 0, 100],
      [0, 'top'],
      [0.5, 'low'],
      [1, 'top'],
    ]);
  });
});
