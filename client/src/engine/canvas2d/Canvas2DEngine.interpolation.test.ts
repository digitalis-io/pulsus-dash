/**
 * Interpolation and missing data in Canvas 2D (#407; T27-002, T27 §10 S1 and S8 on the interim
 * renderer), on a recording context: a step line strokes its corners in place of the plain line, a
 * smooth one its curve, a step fill holds its band, `connect` joins over a NaN, `zero` draws 0 with
 * "no value" in the hover, and `gapAboveMs` breaks a long join.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, FrameSummary, LineStyle, VisSpec } from '../api';
import { galleryEntries } from '../../dev/gallery';
import { harness, pointer, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { Canvas2DEngine } from './Canvas2DEngine';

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

/** One series of 10 samples, 1 s apart, over the window. */
function one(vs: readonly number[]): FrameData {
  return seriesData(
    seriesFrame(
      K(1),
      vs.map((_, k) => T0 + k * 1_000),
      vs,
    ),
  );
}

const ZIGZAG = [0, 10, 0, 10, 0, 10, 0, 10, 0, 10];

/** The path edges (a lineTo after a moveTo or lineTo, in call order) that are not axis-aligned. */
function diagonals(h: Harness): number {
  let n = 0;
  let at: [number, number] | null = null;
  for (const o of h.layer().ops) {
    if (o.op === 'beginPath') at = null;
    if (o.op !== 'moveTo' && o.op !== 'lineTo') continue;
    const p: [number, number] = [o.args[0] as number, o.args[1] as number];
    if (o.op === 'lineTo' && at !== null && p[0] !== at[0] && p[1] !== at[1]) n += 1;
    at = p;
  }
  return n;
}
const pts = (h: Harness, op: 'lineTo' | 'moveTo'): [number, number][] =>
  h
    .layer()
    .calls(op)
    .map((c) => [c.args[0] as number, c.args[1] as number]);

describe('Canvas 2D interpolation (T27-002, S1)', () => {
  it('stepAfter strokes each value held to the next sample', () => {
    const h = show(line({ ...BASE, interpolation: 'stepAfter' }), one(ZIGZAG));
    const to = pts(h, 'lineTo');
    // Every corner: a horizontal hold, then a vertical rise or fall at the next sample.
    const corners = to.filter((p, k) => {
      const prev = to[k - 1];
      return prev !== undefined && p[1] === prev[1] && p[0] > prev[0];
    });
    // Nine holds; the first starts at the path's moveTo.
    expect(corners.length).toBeGreaterThanOrEqual(8);
    // No diagonal: each vertex shares x or y with the one before.
    expect(
      to.every((p, k) => {
        const prev = to[k - 1];
        return prev === undefined || p[0] === prev[0] || p[1] === prev[1];
      }),
    ).toBe(true);
  });

  it('smooth strokes a curve through the samples within their range', () => {
    const plain = show(line(BASE), one(ZIGZAG));
    const h = show(line({ ...BASE, interpolation: 'smooth' }), one(ZIGZAG));
    expect(pts(h, 'lineTo').length).toBeGreaterThan(5 * pts(plain, 'lineTo').length);
    const plot = last(h).plot;
    expect(
      pts(h, 'lineTo').every((p) => p[1] >= plot.y - 1e-9 && p[1] <= plot.y + plot.height),
    ).toBe(true);
  });

  it('a stepped fill holds its band: no path edge is diagonal', () => {
    const h = show(
      line({ fill: { opacity: 40, gradient: 'none' }, stack: null, interpolation: 'stepAfter' }),
      one(ZIGZAG),
    );
    expect(h.layer().calls('fill').length).toBeGreaterThan(0);
    expect(diagonals(h)).toBe(0);
    const linear = show(
      line({ fill: { opacity: 40, gradient: 'none' }, stack: null }),
      one(ZIGZAG),
    );
    expect(diagonals(linear)).toBeGreaterThan(9);
  });
});

describe('Canvas 2D missing data (T27-002, S1)', () => {
  const HOLE = [1, 2, NaN, 4, 5, 6, 7, 8, 9, 10];
  it('gap breaks the line at a NaN; connect joins over it', () => {
    const gap = show(line(BASE), one(HOLE));
    const connect = show(line({ ...BASE, nulls: { mode: 'connect', belowMs: null } }), one(HOLE));
    expect(pts(connect, 'moveTo').length).toBe(pts(gap, 'moveTo').length - 1);
  });

  it('zero draws 0, and the hover reads no value (NaN) at 0', () => {
    const h = show(line({ ...BASE, nulls: { mode: 'zero' } }), one(HOLE));
    const s = last(h);
    expect(s.min).toBe(0);
    const plot = s.plot;
    // The sample at 2 s: 2/9 of the plot.
    pointer(h.canvas, 'pointermove', plot.x + (plot.width * 2) / 9, plot.y + 10);
    h.flush();
    const rows = h.hover.at(-1)?.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBeNaN();
    expect(rows[0]?.drawn).toBe(0);
  });

  it('gapAboveMs breaks a join longer than it', () => {
    const ts = [0, 1, 2, 6, 7].map((k) => T0 + k * 1_000);
    const data = seriesData(seriesFrame(K(1), ts, [1, 2, 3, 4, 5]));
    const joined = show(line(BASE), data);
    const broken = show(line({ ...BASE, gapAboveMs: 2_000 }), data);
    expect(pts(broken, 'moveTo').length).toBe(pts(joined, 'moveTo').length + 1);
  });
});

describe('Canvas 2D interpolation gallery pages (S8)', () => {
  it('each page draws its style', () => {
    const w = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
    const entries = galleryEntries(w);
    const want: Record<string, (h: Harness) => boolean> = {
      'line-step': (h) => h.layer().calls('lineTo').length > 40,
      'line-smooth': (h) => h.layer().calls('lineTo').length > 400,
      'line-missing': (h) => h.layer().calls('moveTo').length >= 4,
    };
    for (const [id, ok] of Object.entries(want)) {
      const e = entries.find((x) => x.id === id);
      if (e === undefined) throw new Error(id);
      expect(ok(show(e.spec, e.data, w)), id).toBe(true);
    }
  });
});
