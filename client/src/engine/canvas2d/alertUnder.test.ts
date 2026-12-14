// unit:alert-under-parity, TS side (#526 part B §3.2; T27-010, T27-013 (b), (c)): the firing tint
// rasterised per pixel column (the worst state of each column, equal runs one rect), and the range
// areas on the value axis, clamped to the plot. `alert-under.json` holds these rects for the Rust
// port (dash-scene `tests/alert_under.rs`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { opacity } from '../../styles/tokens';
import type { AlertPaint, PlotRect, ThresholdState, TimeWindow } from '../api';
import { alertUnderRects, tintRects, type UnderRect } from './alertUnder';

const FIXTURES = join(process.cwd(), '..', 'engine', 'fixtures');
const at = (h: number, m: number, s = 0): number => Date.UTC(2026, 10, 19, h, m, s);
const PLOT: PlotRect = { x: 40, y: 10, width: 360, height: 200 };
type Tint = AlertPaint['tint'][number];
const tint = (fromMs: number, toMs: number | null, state: ThresholdState): Tint => ({
  fromMs,
  toMs,
  state,
});
/** Each rect as [plot-relative x, width, state]. */
const runs = (plot: PlotRect, w: TimeWindow, t: readonly Tint[]) =>
  tintRects(plot, w, t).map((r) => [r.x - plot.x, r.width, r.state]);

describe('tint raster', () => {
  const adjacent = [
    tint(at(12, 0), at(12, 30), 'watch'),
    tint(at(12, 30), at(12, 30, 5), 'failing'),
    tint(at(12, 30, 5), at(13, 0), 'watch'),
  ];

  it('(a) 10 s a pixel: the 5 s failing interval holds its column', () => {
    expect(runs(PLOT, { fromMs: at(12, 0), toMs: at(13, 0) }, adjacent)).toEqual([
      [0, 180, 'watch'],
      [180, 1, 'failing'],
      [181, 179, 'watch'],
    ]);
  });

  it('(b) 12 px a second: each boundary at its column', () => {
    expect(runs(PLOT, { fromMs: at(12, 29, 50), toMs: at(12, 30, 20) }, adjacent)).toEqual([
      [0, 120, 'watch'],
      [120, 60, 'failing'],
      [180, 180, 'watch'],
    ]);
  });

  // 1 200 disjoint 1 s intervals 1 s apart from 12:00.
  const many = Array.from({ length: 1200 }, (_, k) =>
    tint(at(12, 0, 2 * k + 1), at(12, 0, 2 * k + 2), 'failing'),
  );

  it('(c) 40 h on 400 px: one rect, at most a column each', () => {
    const plot = { ...PLOT, width: 400 };
    const r = tintRects(plot, { fromMs: at(12, 0), toMs: at(12, 0) + 40 * 3_600_000 }, many);
    expect(r).toHaveLength(1);
    expect(r.length).toBeLessThanOrEqual(401);
    expect(r[0]?.state).toBe('failing');
  });

  it('(d) 2 400 s on 3 840 px: every interval its own rect', () => {
    // 1.6 px each and 1.6 px apart: a gap holds no whole column one time in five, so the states
    // alternate (equal neighbours would rightly join into one run).
    const alternating = many.map(
      (t, k) => ({ ...t, state: k % 2 === 0 ? 'failing' : 'watch' }) as const,
    );
    const plot = { ...PLOT, width: 3840 };
    const r = tintRects(plot, { fromMs: at(12, 0), toMs: at(12, 40) }, alternating);
    expect(r).toHaveLength(1200);
    expect(r.map((x) => x.state)).toEqual(alternating.map((t) => t.state));
  });

  it('the last column is clipped to the plot; an open end reaches the right edge', () => {
    const plot = { ...PLOT, width: 100.5 };
    const r = tintRects(plot, { fromMs: at(12, 0), toMs: at(13, 0) }, [
      tint(at(12, 30), null, 'degraded'),
    ]);
    expect(r).toEqual([{ x: plot.x + 50, width: 50.5, state: 'degraded' }]);
  });
});

interface Row {
  case: string;
  plot: PlotRect;
  window: TimeWindow;
  domain: { min: number; max: number };
  paint: AlertPaint;
  rects: UnderRect[];
}

describe('alert under rects', () => {
  const yOf =
    (plot: PlotRect, d: { min: number; max: number }) =>
    (v: number): number =>
      plot.y + (1 - (v - d.min) / (d.max - d.min)) * plot.height;
  const rows = JSON.parse(readFileSync(join(FIXTURES, 'alert-under.json'), 'utf8')) as Row[];

  it('a pinned 0–10 axis: an inside area over −5–15 fills the plot, the outside ones nothing', () => {
    const w = { fromMs: at(12, 0), toMs: at(13, 0) };
    const d = { min: 0, max: 10 };
    const r = alertUnderRects(PLOT, w, yOf(PLOT, d), {
      tint: [],
      areas: [
        { lo: -5, hi: 15, state: 'degraded' },
        { lo: null, hi: -5, state: 'watch' },
        { lo: 15, hi: null, state: 'watch' },
      ],
      laneRows: 0,
      problem: [],
    });
    expect(r).toEqual([{ kind: 'area', ...PLOT, state: 'degraded', alpha: opacity['alert-band'] }]);
  });

  it('areas first, then the tint; an open end to the right edge', () => {
    const w = { fromMs: at(12, 0), toMs: at(13, 0) };
    const r = alertUnderRects(PLOT, w, yOf(PLOT, { min: 0, max: 10 }), {
      tint: [tint(at(12, 45), null, 'failing')],
      areas: [{ lo: 5, hi: null, state: 'watch' }],
      laneRows: 0,
      problem: [],
    });
    expect(r).toEqual([
      {
        kind: 'area',
        x: 40,
        y: 10,
        width: 360,
        height: 100,
        state: 'watch',
        alpha: opacity['alert-band'],
      },
      {
        kind: 'tint',
        x: 310,
        y: 10,
        width: 90,
        height: 200,
        state: 'failing',
        alpha: opacity['alert-span'],
      },
    ]);
  });

  it("alert-under.json: every row's rects are this module's", () => {
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const row of rows) {
      expect(
        alertUnderRects(row.plot, row.window, yOf(row.plot, row.domain), row.paint),
        row.case,
      ).toEqual(row.rects);
    }
    expect(rows.some((r) => r.rects.length > 0)).toBe(true);
  });
});
