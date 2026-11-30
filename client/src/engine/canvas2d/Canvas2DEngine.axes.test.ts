/**
 * Value axes in Canvas 2D (#408; T27-006, T27 §10 S4 and S8 on the interim renderer), on a
 * recording context: a log axis labels its decades and does not draw values ≤ 0 (the summary
 * counts them), soft limits widen, hard limits fix and clip (the summary counts what lies
 * outside), decimals, the axis label, and a right axis for the series bound to it, each axis in its
 * first series' colour.
 */
import { describe, expect, it } from 'vitest';
import type { AxisSpec, FrameData, FrameSummary, LineStyle, VisSpec } from '../api';
import { galleryEntries } from '../../dev/gallery';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { seriesPalette } from '../../styles/tokens';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex } from './palette';

const T0 = 1_000_000;
const W = { fromMs: T0, toMs: T0 + 9_000 };
const K = (j: number): string => j.toString(16).padStart(16, '0');
const BASE: LineStyle = { fill: 'auto', stack: null };
const AXIS: AxisSpec = {
  side: 'left',
  scale: { kind: 'linear' },
  softMin: null,
  softMax: null,
  min: null,
  max: null,
  label: '',
  decimals: null,
};

const line = (
  axes: readonly AxisSpec[],
  extra: Partial<VisSpec & { kind: 'line' }> = {},
): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  style: BASE,
  axes,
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

/** One series of 10 samples, 1 s apart. */
const one = (vs: readonly number[], key = K(1)) =>
  seriesFrame(
    key,
    vs.map((_, k) => T0 + k * 1_000),
    vs,
  );
const texts = (h: Harness): string[] =>
  h
    .layer()
    .calls('fillText')
    .map((c) => c.args[0] as string);

describe('Canvas 2D log axis (T27-006, S4)', () => {
  const LOG10: AxisSpec = { ...AXIS, scale: { kind: 'log', base: 10 } };
  const VS = [0, -1, 1, 10, 100, 1000, 30, 3, 300, 3000];

  it('labels its decades, draws no value ≤ 0 and counts them', () => {
    const h = show(line([LOG10]), seriesData(one(VS)));
    const s = last(h);
    expect(texts(h)).toEqual(expect.arrayContaining(['1', '10', '100', '1k', '10k']));
    expect(s.valueAxis).toEqual({ min: 1, max: 10_000, manual: false });
    expect(s.excluded).toEqual({ nonPositive: 2, outside: 0 });
    // The decades are evenly spaced.
    const ys = h
      .layer()
      .calls('fillText')
      .filter((c) => ['1', '10', '100'].includes(c.args[0] as string))
      .map((c) => c.args[2] as number);
    expect(Math.abs((ys[0] ?? 0) - (ys[1] ?? 0) - ((ys[1] ?? 0) - (ys[2] ?? 0)))).toBeLessThan(
      1e-9,
    );
  });

  it('a linear axis keeps today’s picture (no excluded counts)', () => {
    const h = show(line([AXIS]), seriesData(one(VS)));
    expect(last(h).excluded).toBeUndefined();
  });
});

describe('Canvas 2D limits, decimals and label (T27-006, S4)', () => {
  const VS = [10, 60, 70, -5, 20, 25, 30, 35, 40, 45];

  it('soft limits widen the auto domain only', () => {
    const h = show(line([{ ...AXIS, softMax: 200 }]), seriesData(one(VS)));
    expect(last(h).valueAxis?.max).toBeGreaterThanOrEqual(200);
  });

  it('hard limits fix the domain, clip and count the values outside', () => {
    const h = show(line([{ ...AXIS, min: 0, max: 50 }]), seriesData(one(VS)));
    const s = last(h);
    expect(s.valueAxis).toEqual({ min: 0, max: 50, manual: false });
    expect(s.excluded).toEqual({ nonPositive: 0, outside: 3 });
    expect(h.layer().calls('clip').length).toBeGreaterThan(0);
  });

  it('decimals fix the tick labels, and the label is drawn turned along the axis', () => {
    const h = show(line([{ ...AXIS, decimals: 1, label: 'Requests' }]), seriesData(one(VS)));
    expect(texts(h)).toEqual(expect.arrayContaining(['0.0', '20.0', 'Requests']));
    expect(
      h
        .layer()
        .calls('rotate')
        .some((c) => c.args[0] === -Math.PI / 2),
    ).toBe(true);
    // The label's band moves the plot right.
    const plain = show(line([AXIS]), seriesData(one(VS)));
    expect(last(h).plot.x).toBeGreaterThan(last(plain).plot.x);
  });

  it('a pin (#93) wins over the limits', () => {
    const h = show(
      line([{ ...AXIS, min: 0, max: 50 }], { valueRange: { min: 5, max: 7 } }),
      seriesData(one(VS)),
    );
    expect(last(h).valueAxis).toEqual({ min: 5, max: 7, manual: true });
  });
});

describe('Canvas 2D right axis (T27-006, VIZ-019)', () => {
  const a = one([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], K(1));
  const b = one([100, 300, 200, 500, 400, 600, 700, 650, 800, 900], K(2));
  const spec = line([AXIS, { ...AXIS, side: 'right', label: 'Latency' }], {
    seriesStyle: { [K(2)]: { ...BASE, axis: 'right' } },
  });

  it('draws the right ticks right of the plot, each axis in its first series’ colour', () => {
    const h = show(spec, seriesData(a, b));
    const plot = last(h).plot;
    const single = show(line([AXIS]), seriesData(a, b));
    expect(plot.width).toBeLessThan(last(single).plot.width);
    const right = h
      .layer()
      .calls('fillText')
      .filter((c) => (c.args[1] as number) > plot.x + plot.width);
    expect(right.map((c) => c.args[0])).toEqual(expect.arrayContaining(['0', '1k']));
    // The title, turned along the plot right of the tick labels.
    const title = h
      .layer()
      .calls('fillText')
      .find((c) => c.args[0] === 'Latency');
    expect(title?.transform[4]).toBeGreaterThan(plot.x + plot.width);
    const colour = (k: string): string =>
      seriesPalette.dark[seriesColourIndex(seriesFrame(k, [], []))] ?? '';
    expect(right.some((c) => c.fillStyle === colour(K(2)))).toBe(true);
    const leftLabel = h
      .layer()
      .calls('fillText')
      .find((c) => c.args[0] === '10');
    expect(leftLabel?.fillStyle).toBe(colour(K(1)));
  });

  it('a series bound right is drawn on the right scale', () => {
    const h = show(spec, seriesData(a, b));
    const s = last(h);
    // The left axis is the left series' own: 0 to 10.
    expect(s.valueAxis).toEqual({ min: 0, max: 10, manual: false });
  });
});

describe('Canvas 2D axes gallery pages (S8)', () => {
  it('each page draws its axes', () => {
    const w = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
    const entries = galleryEntries(w);
    const want: Record<string, (h: Harness) => boolean> = {
      'line-log': (h) => texts(h).includes('1k') && (last(h).excluded?.nonPositive ?? 0) > 0,
      'line-two-axes': (h) =>
        h
          .layer()
          .calls('fillText')
          .some((c) => (c.args[1] as number) > last(h).plot.x + last(h).plot.width),
    };
    for (const [id, ok] of Object.entries(want)) {
      const e = entries.find((x) => x.id === id);
      if (e === undefined) throw new Error(id);
      expect(ok(show(e.spec, e.data, w)), id).toBe(true);
    }
  });
});
