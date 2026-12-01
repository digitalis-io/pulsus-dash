/**
 * Colour by in Canvas 2D (#484; T30-004, T30-005, T30-006 on the interim renderer), on a recording
 * context: `value` strokes with one vertical gradient of 64 LUT stops from the domain's low row to
 * its high row; `thresholds` strokes each band clipped to its rows in its state colour (the base in
 * `ok`); a fill takes the same colouring; forced colours draw each band's pattern in the series
 * colour; `series` and absent draw as before. On a log axis (#408) the ramp's rows and the bands'
 * follow the scale.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, FrameSummary, VisSpec } from '../api';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { seriesPalette, size, valueRamp } from '../../styles/tokens';
import type { RecordedOp } from '../../test/recordingContext';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex, themeColours } from './palette';
import { tickY } from './valueTicks';

const T0 = 1_000_000;
const TS = Array.from({ length: 10 }, (_, i) => T0 + i * 1_000);
const W = { fromMs: T0, toMs: T0 + 9_000 };
const K = (j: number): string => j.toString(16).padStart(16, '0');

type LineSpec = Extract<VisSpec, { kind: 'line' }>;
const THRESHOLDS: LineSpec['thresholds'] = [
  { value: 50, state: 'watch', label: '' },
  { value: 75, state: 'failing', label: '' },
];

const line = (extra: Partial<LineSpec> = {}): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  thresholds: THRESHOLDS,
  ...extra,
});

/** One series rising 0 → 108. */
const ramp = (): FrameData =>
  seriesData(
    seriesFrame(
      K(1),
      TS,
      TS.map((_, k) => k * 12),
    ),
  );

function show(spec: VisSpec, data: FrameData = ramp()): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow(W);
  h.frame.resize(800, 240, 1);
  h.flush();
  return h;
}

function last(h: Harness): FrameSummary {
  const s = h.a11y.at(-1);
  if (s === undefined) throw new Error('no a11y summary');
  return s;
}

/** The series strokes (the line width), not the threshold lines (a hairline). */
const lineStrokes = (ops: readonly RecordedOp[]): RecordedOp[] =>
  ops.filter((o) => o.op === 'stroke' && o.lineWidth === size['chart-line']);

const rowOf = (h: Harness): ((v: number) => number) => {
  const s = last(h);
  const axis = s.valueAxis;
  if (axis === null) throw new Error('no value axis');
  return (v) => tickY(v, axis.min, axis.max, s.plot.y, s.plot.height);
};

const series = seriesPalette.dark[seriesColourIndex(seriesFrame(K(1), TS, TS))] ?? '';
const by = (d2: 'series' | 'value' | 'thresholds'): Partial<LineSpec> => ({
  colourBy: { d2, d3: d2, axis: 'left' },
});

describe('Canvas 2D colour by (T30-004, T30-005)', () => {
  it('value: one vertical gradient of 64 LUT stops from the domain low row to its high row', () => {
    const h = show(line({ ...by('value'), colourDomain: { lo: 0, hi: 100 } }));
    const row = rowOf(h);
    const ops = h.layer().ops;
    const grads = ops.filter((o) => o.op === 'createLinearGradient');
    expect(grads.length).toBeGreaterThan(0);
    const g = grads[0]?.args ?? [];
    // Vertical: x0 = x1, from the low value's row (bottom) up to the high value's row.
    expect(g[0]).toBe(g[2]);
    expect(Number(g[1])).toBeCloseTo(row(0), 6);
    expect(Number(g[3])).toBeCloseTo(row(100), 6);
    const at = ops.indexOf(grads[0] as RecordedOp);
    const stops = ops.slice(at + 1, at + 65).filter((o) => o.op === 'addColorStop');
    expect(stops).toHaveLength(64);
    expect(stops[0]?.args).toEqual([0, valueRamp.dark[0].toLowerCase()]);
    expect(stops[63]?.args).toEqual([1, valueRamp.dark[4].toLowerCase()]);
    const strokes = lineStrokes(ops);
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.every((o) => o.strokeStyle === 'gradient-or-pattern')).toBe(true);
  });

  it('value without a domain spans the axis auto domain, never the camera pin', () => {
    const auto = last(show(line(by('value')))).valueAxis;
    if (auto === null) throw new Error('no value axis');
    const h = show(line({ ...by('value'), valueRange: { min: -50, max: 300 } }));
    const row = rowOf(h);
    const g = h.layer().calls('createLinearGradient')[0]?.args ?? [];
    expect(Number(g[1])).toBeCloseTo(row(auto.min), 6);
    expect(Number(g[3])).toBeCloseTo(row(auto.max), 6);
  });

  it('thresholds: each band clipped to its rows in its state colour, the base in ok', () => {
    const h = show(line(by('thresholds')));
    const row = rowOf(h);
    const ops = h.layer().ops;
    const state = themeColours('dark').state;
    const strokes = lineStrokes(ops).map((o) => o.strokeStyle);
    expect(strokes).toContain(state.ok);
    expect(strokes).toContain(state.watch);
    expect(strokes).toContain(state.failing);
    expect(strokes).not.toContain(series);
    const bandOf = (colour: string): [number, number] => {
      const at = ops.findIndex(
        (o) => o.op === 'stroke' && o.lineWidth === size['chart-line'] && o.strokeStyle === colour,
      );
      const r = ops.slice(0, at).findLast((o) => o.op === 'rect');
      if (r === undefined) throw new Error(`no clip before ${colour}`);
      const y = Number(r.args[1]);
      return [y, y + Number(r.args[3])];
    };
    expect(bandOf(state.failing)[1]).toBeCloseTo(row(75), 6);
    expect(bandOf(state.watch)[0]).toBeCloseTo(row(75), 6);
    expect(bandOf(state.watch)[1]).toBeCloseTo(row(50), 6);
    expect(bandOf(state.ok)[0]).toBeCloseTo(row(50), 6);
  });

  it('thresholds: a fill is painted in the band colours too', () => {
    const h = show(
      line({
        ...by('thresholds'),
        style: { fill: { opacity: 40, gradient: 'none' }, stack: null },
      }),
    );
    const state = themeColours('dark').state;
    const fills = h
      .layer()
      .calls('fill')
      .map((o) => (o.stops?.[0]?.[1] ?? o.fillStyle).slice(0, 7).toUpperCase());
    expect(fills).toContain(state.watch.toUpperCase());
    expect(fills).toContain(state.ok.toUpperCase());
  });

  it('value and thresholds on a log 10 axis: the rows follow the scale (T30-002, T27-006)', () => {
    const LOG = {
      axes: [{ side: 'left' as const, scale: { kind: 'log' as const, base: 10 as const } }],
    };
    // One series 1 → 10 000 over the window: the axis is the decades 1 to 10 000.
    const decades = (): FrameData =>
      seriesData(
        seriesFrame(
          K(1),
          TS,
          TS.map((_, k) => 10 ** ((4 * k) / 9)),
        ),
      );
    const h = show(line({ ...LOG, ...by('value'), colourDomain: { lo: 10, hi: 1000 } }), decades());
    const s = last(h);
    const top = s.plot.y;
    const bottom = s.plot.y + s.plot.height;
    // log10 position over [0, 4]: 10 is a quarter up, 1000 three quarters.
    const logRow = (v: number): number => bottom - (Math.log10(v) / 4) * (bottom - top);
    const g = h.layer().calls('createLinearGradient')[0]?.args ?? [];
    expect(Number(g[1])).toBeCloseTo(logRow(10), 6);
    expect(Number(g[3])).toBeCloseTo(logRow(1000), 6);
    const t = show(
      line({
        ...LOG,
        ...by('thresholds'),
        thresholds: [{ value: 100, state: 'watch', label: '' }],
      }),
      decades(),
    );
    const ops = t.layer().ops;
    const watch = themeColours('dark').state.watch;
    const at = ops.findIndex(
      (o) => o.op === 'stroke' && o.lineWidth === size['chart-line'] && o.strokeStyle === watch,
    );
    const clip = ops.slice(0, at).findLast((o) => o.op === 'rect');
    expect(Number(clip?.args[1]) + Number(clip?.args[3])).toBeCloseTo(logRow(100), 6);
  });

  it('series, and no colourBy, stroke in the series colour only', () => {
    for (const extra of [by('series'), {}]) {
      const h = show(line(extra));
      const strokes = lineStrokes(h.layer().ops).map((o) => o.strokeStyle);
      expect(strokes.length).toBeGreaterThan(0);
      expect(new Set(strokes)).toEqual(new Set([series]));
      expect(h.layer().calls('createLinearGradient')).toHaveLength(0);
    }
  });

  it('forced colours: series colours, each band in its pattern (watch [8, 4], failing dot)', () => {
    const h = show(line({ ...by('series'), bandPatterns: true }));
    const ops = h.layer().ops;
    const strokes = lineStrokes(ops);
    expect(new Set(strokes.map((o) => o.strokeStyle))).toEqual(new Set([series]));
    const dashes = h
      .layer()
      .calls('setLineDash')
      .map((o) => JSON.stringify(o.args[0]));
    expect(dashes).toContain(JSON.stringify([8, 4]));
    expect(dashes).toContain(JSON.stringify([]));
    // Failing: round dots (a zero dash with round caps).
    expect(dashes.some((d) => d.startsWith('[0,'))).toBe(true);
  });
});
