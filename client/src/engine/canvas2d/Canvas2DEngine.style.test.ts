/**
 * The styled fill and the stacks in Canvas 2D (#405; T27-003, T27-004, T27 §10 S2 and S8 on the
 * interim renderer), on a recording context: every shown series filled before any stroke (no 1–4
 * cap), the stacked lines on their tops, raw values in the hover with the drawn top, the percent
 * axis, the scheme's state colours, a selection dimming the unmatched fills, and the gallery pages.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, FrameSummary, LineStyle, VisSpec } from '../api';
import { galleryEntries } from '../../dev/gallery';
import { harness, pointer, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { seriesPalette, size } from '../../styles/tokens';
import type { RecordedOp } from '../../test/recordingContext';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex, themeColours, withAlpha } from './palette';
import { tickY } from './valueTicks';

const T0 = 1_000_000;
const TS = Array.from({ length: 10 }, (_, i) => T0 + i * 1_000);
const W = { fromMs: T0, toMs: T0 + 9_000 };
const K = (j: number): string => j.toString(16).padStart(16, '0');

const line = (
  style: LineStyle,
  extra: Partial<Extract<VisSpec, { kind: 'line' }>> = {},
): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  area: true,
  style,
  ...extra,
});

function show(spec: VisSpec, data: FrameData, w = W): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow(w);
  h.frame.resize(800, 240, 1);
  h.flush();
  return h;
}

function last(h: Harness): FrameSummary {
  const s = h.a11y.at(-1);
  if (s === undefined) throw new Error('no a11y summary');
  return s;
}

/** Five series at 1, 2, 3, 4, 5 (constant). */
const five = (): FrameData =>
  seriesData(
    ...[1, 2, 3, 4, 5].map((j) =>
      seriesFrame(
        K(j),
        TS,
        TS.map(() => j),
      ),
    ),
  );

describe('Canvas 2D styled fill (T27-003)', () => {
  it('fills every shown series (no 1–4 cap) before any stroke', () => {
    const h = show(line({ fill: { opacity: 40, gradient: 'none' }, stack: null }), five());
    const ops = h.layer().ops;
    const fills = ops.flatMap((o, k) => (o.op === 'fill' ? [k] : []));
    const strokes = ops.flatMap((o, k) => (o.op === 'stroke' ? [k] : []));
    expect(fills.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...fills)).toBeLessThan(Math.min(...strokes));
    // Flat at 40 %: both stops at the same alpha, per series.
    const stops = h.layer().calls('addColorStop');
    const c = seriesPalette.dark[seriesColourIndex(seriesFrame(K(1), TS, []))] ?? '';
    expect(stops[0]?.args).toEqual([0, withAlpha(c, 0.4)]);
    expect(stops[1]?.args).toEqual([1, withAlpha(c, 0.4)]);
  });

  it('the opacity gradient fades to 0 at the floor; null fills nothing', () => {
    const h = show(line({ fill: { opacity: 50, gradient: 'opacity' }, stack: null }), five());
    const stops = h.layer().calls('addColorStop');
    expect(stops[1]?.args[1]).toMatch(/00$/);
    const none = show(line({ fill: null, stack: null }), five());
    expect(none.layer().calls('createLinearGradient')).toHaveLength(0);
  });

  it('scheme paints the pieces past each threshold in its state colour', () => {
    const data = seriesData(
      seriesFrame(
        K(1),
        TS,
        TS.map(() => 100),
      ),
    );
    const h = show(
      line(
        { fill: { opacity: 50, gradient: 'scheme' }, stack: null },
        {
          thresholds: [
            { value: 80, state: 'watch', label: '' },
            { value: 95, state: 'failing', label: '' },
          ],
        },
      ),
      data,
    );
    const styles = h
      .layer()
      .ops.filter((o) => o.op === 'fill')
      .map((o) => o.fillStyle);
    const state = themeColours('dark').state;
    expect(styles).toContain(withAlpha(state.failing, 0.5));
    expect(styles).toContain(withAlpha(state.watch, 0.5));
  });
});

describe('Canvas 2D scheme strokes (T27-003)', () => {
  /** The series strokes (the line width), not the threshold lines (a hairline). */
  const lineStrokes = (ops: readonly RecordedOp[]): RecordedOp[] =>
    ops.filter((o) => o.op === 'stroke' && o.lineWidth === size['chart-line']);
  const ramp = (): FrameData =>
    seriesData(
      seriesFrame(
        K(1),
        TS,
        TS.map((_, k) => k * 12),
      ),
    );
  const spec = (gradient: 'scheme' | 'none'): VisSpec =>
    line(
      { fill: { opacity: 30, gradient }, stack: null },
      {
        thresholds: [
          { value: 50, state: 'watch', label: '' },
          { value: 75, state: 'failing', label: '' },
        ],
      },
    );

  it('strokes each band of the line in its step state colour, clipped at the threshold rows', () => {
    const h = show(spec('scheme'), ramp());
    const s = last(h);
    const axis = s.valueAxis;
    if (axis === null || axis === undefined) throw new Error('no value axis');
    const row = (v: number): number => tickY(v, axis.min, axis.max, s.plot.y, s.plot.height);
    const ops = h.layer().ops;
    const state = themeColours('dark').state;
    const series = seriesPalette.dark[seriesColourIndex(seriesFrame(K(1), TS, TS))] ?? '';
    const strokes = lineStrokes(ops).map((o) => o.strokeStyle);
    expect(strokes).toContain(state.watch);
    expect(strokes).toContain(state.failing);
    expect(strokes).toContain(series);
    // Each band's stroke is clipped to the band: the last rect before it spans the band's rows.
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
    expect(bandOf(series)[0]).toBeCloseTo(row(50), 6);
  });

  it('a fill without scheme strokes the line in its series colour only', () => {
    const h = show(spec('none'), ramp());
    const state = themeColours('dark').state;
    const strokes = lineStrokes(h.layer().ops).map((o) => o.strokeStyle);
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes).not.toContain(state.watch);
    expect(strokes).not.toContain(state.failing);
  });
});

describe('Canvas 2D stacks (T27-004)', () => {
  it('draws the tops, the summary on them, and raw values with the drawn top in the hover', () => {
    const style: LineStyle = {
      fill: { opacity: 40, gradient: 'none' },
      stack: { mode: 'normal', group: 'A' },
    };
    const h = show(line(style), five());
    const s = last(h);
    expect(s.max).toBe(15);
    const plot = s.plot;
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 2, plot.y + 10);
    h.flush();
    const rows = h.hover.at(-1)?.rows ?? [];
    expect(rows.map((r) => [r.value, r.drawn])).toEqual([
      [1, 1],
      [2, 3],
      [3, 6],
      [4, 10],
      [5, 15],
    ]);
  });

  it('a percent stack draws on a 0–100 % axis', () => {
    const style: LineStyle = { fill: 'auto', stack: { mode: 'percent', group: 'A' } };
    const h = show(line(style), five());
    const s = last(h);
    expect(s.max).toBeCloseTo(100, 9);
    expect(s.valueAxis).toEqual({ min: 0, max: 100, manual: false });
  });

  it('the gallery pages draw every series with a fill', () => {
    const entries = galleryEntries({
      fromMs: Date.UTC(2026, 10, 19, 12),
      toMs: Date.UTC(2026, 10, 19, 13),
    });
    for (const id of ['line-fill', 'line-stacked', 'line-percent', 'line-breach']) {
      const e = entries.find((x) => x.id === id);
      if (e === undefined) throw new Error(id);
      const h = show(e.spec, e.data, {
        fromMs: Date.UTC(2026, 10, 19, 12),
        toMs: Date.UTC(2026, 10, 19, 13),
      });
      const fills = h.layer().ops.filter((o) => o.op === 'fill');
      expect(fills.length, id).toBeGreaterThan(0);
      expect(last(h).seriesShown, id).toBe(e.data.kind === 'series' ? e.data.series.length : 0);
    }
  });
});
