/**
 * The draw styles in Canvas 2D (#406; T27-001, T27-005, T27 §10 S3 and S8 on the interim renderer),
 * on a recording context: the stroke width, a dash cut along the line (no plain stroke), dots,
 * bars from the floor, points `auto` by spacing and `always`, points only, and negative-Y drawn
 * below 0 with the raw value in the hover.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, FrameSummary, LineStyle, VisSpec } from '../api';
import { galleryEntries } from '../../dev/gallery';
import { harness, pointer, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { seriesPalette } from '../../styles/tokens';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex, withAlpha } from './palette';

const T0 = 1_000_000;
const W = { fromMs: T0, toMs: T0 + 9_000 };
const K = (j: number): string => j.toString(16).padStart(16, '0');
const BASE: LineStyle = { fill: 'auto', stack: null };

const line = (style: LineStyle): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  style,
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

/** One series of `n` samples over the window at value `v` (constant) or `vs`. */
function one(n: number, vs?: (k: number) => number): FrameData {
  const ts = Array.from({ length: n }, (_, k) => T0 + (k * 9_000) / (n - 1));
  return seriesData(
    seriesFrame(
      K(1),
      ts,
      ts.map((_, k) => (vs === undefined ? 5 : vs(k))),
    ),
  );
}

describe('Canvas 2D draw styles (T27-001)', () => {
  it('strokes the line at the style width', () => {
    const h = show(line({ ...BASE, width: 3 }), one(10));
    const widths = h
      .layer()
      .calls('stroke')
      .map((o) => o.lineWidth);
    expect(widths).toContain(3);
    expect(widths).not.toContain(1.5);
  });

  it('a dash replaces the plain stroke with dashes along the line', () => {
    const plain = show(line(BASE), one(10));
    const dashed = show(line({ ...BASE, dash: [8, 4] }), one(10));
    // The plain line: one moveTo per series path; the dashed one: one per dash.
    const moves = (h: Harness) => h.layer().calls('moveTo').length;
    expect(moves(dashed)).toBeGreaterThan(moves(plain) + 10);
    expect(dashed.layer().calls('stroke')).toHaveLength(plain.layer().calls('stroke').length);
  });

  it('a line at the edge of its axis is whole; a fixed axis cuts at the plot (#883)', () => {
    const styles: Partial<LineStyle>[] = [
      { dash: [8, 4] },
      { dash: 'dot' },
      { interpolation: 'stepAfter' },
      { interpolation: 'smooth' },
      { points: 'always', pointSize: 8 },
    ];
    // Flat at 5: the top of its axis, [0, 5].
    const clip = (style: LineStyle, max: number | null): number[] => {
      const spec = line(style);
      const axis = { side: 'left', softMin: null, softMax: null, min: null, max } as const;
      const more = { scale: { kind: 'linear' }, label: '', decimals: null } as const;
      const h = show(
        max === null || spec.kind !== 'line' ? spec : { ...spec, axes: [{ ...axis, ...more }] },
        one(10),
      );
      const { plot } = last(h);
      const rects = h
        .layer()
        .calls('rect')
        .map((c) => c.args as number[])
        .filter((r) => r[0] === plot.x && r[2] === plot.width);
      const r = rects.at(-1) ?? [];
      return [plot.y - (r[1] ?? NaN), (r[1] ?? NaN) + (r[3] ?? NaN) - plot.y - plot.height];
    };
    for (const s of styles) {
      const style = { ...BASE, width: 4, ...s };
      // At least the line's half width and a point's radius over the plot, and under it.
      for (const room of clip(style, null)) expect(room).toBeGreaterThanOrEqual(4);
      expect(clip(style, 5)).toEqual([0, 0]);
    }
  });

  it('dots are discs every 3 × width + 1', () => {
    const h = show(line({ ...BASE, dash: 'dot', width: 2 }), one(10));
    const arcs = h.layer().calls('arc');
    expect(arcs.length).toBeGreaterThan(50);
    expect(arcs[0]?.args[2]).toBe(1);
    const xs = arcs.slice(0, 3).map((a) => a.args[0] as number);
    expect((xs[1] ?? 0) - (xs[0] ?? 0)).toBeCloseTo(7, 9);
  });

  it('bars: one rectangle per sample from 0, opaque without a fill opacity', () => {
    const h = show(line({ ...BASE, draw: 'bars' }), one(10));
    const plot = last(h).plot;
    const c = seriesPalette.dark[seriesColourIndex(seriesFrame(K(1), [], []))] ?? '';
    const bars = h
      .layer()
      .calls('fillRect')
      .filter((o) => o.fillStyle === withAlpha(c, 1));
    expect(bars).toHaveLength(10);
    // From the floor, 0, at the plot's bottom.
    for (const b of bars) {
      const [, y, , hgt] = b.args as number[];
      expect((y ?? 0) + (hgt ?? 0)).toBeCloseTo(plot.y + plot.height, 6);
    }
    const translucent = show(
      line({ fill: { opacity: 50, gradient: 'none' }, stack: null, draw: 'bars' }),
      one(10),
    );
    expect(
      translucent
        .layer()
        .calls('fillRect')
        .some((o) => o.fillStyle.endsWith('80')),
    ).toBe(true);
    // No band fill under the bars.
    expect(translucent.layer().calls('createLinearGradient')).toHaveLength(0);
  });

  it('points: auto on sparse data, off on dense; always; points only', () => {
    const arcs = (h: Harness) => h.layer().calls('arc').length;
    expect(arcs(show(line({ ...BASE, points: 'auto' }), one(10)))).toBe(10);
    expect(arcs(show(line({ ...BASE, points: 'auto' }), one(200)))).toBe(0);
    expect(arcs(show(line({ ...BASE, points: 'always' }), one(200)))).toBe(200);
    const only = show(line({ ...BASE, draw: 'points' }), one(10));
    expect(arcs(only)).toBe(10);
    expect(only.layer().calls('stroke')).toHaveLength(0);
  });

  it('width 0 draws no stroke', () => {
    const h = show(line({ ...BASE, width: 0 }), one(10));
    expect(h.layer().calls('stroke')).toHaveLength(0);
  });
});

describe('Canvas 2D negative-Y (T27-005, S3)', () => {
  it('draws −5, the hover reads 5', () => {
    const h = show(line({ ...BASE, negateY: true }), one(10));
    const s = last(h);
    expect(s.max).toBe(-5);
    // The axis keeps 0 at its top: the picture hangs from 0.
    expect(s.valueAxis?.max).toBe(0);
    const plot = s.plot;
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 2, plot.y + 10);
    h.flush();
    expect(h.hover.at(-1)?.rows.map((r) => [r.value, r.drawn])).toEqual([[5, -5]]);
  });
});

describe('Canvas 2D draw-style gallery pages (S8)', () => {
  it('each page draws its style', () => {
    const w = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
    const entries = galleryEntries(w);
    const want: Record<string, (h: Harness) => boolean> = {
      'line-styles': (h) => h.layer().calls('arc').length > 0,
      'line-dots': (h) => h.layer().calls('arc').length > 50,
      'line-points': (h) => h.layer().calls('stroke').length === 0,
      'line-bars': (h) => h.layer().calls('fillRect').length > 20,
      'line-negative': (h) => (last(h).max ?? 1) <= 0,
    };
    for (const [id, ok] of Object.entries(want)) {
      const e = entries.find((x) => x.id === id);
      if (e === undefined) throw new Error(id);
      expect(ok(show(e.spec, e.data, w)), id).toBe(true);
    }
  });
});
