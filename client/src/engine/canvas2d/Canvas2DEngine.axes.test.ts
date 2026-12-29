/**
 * Value axes in Canvas 2D (#408; T27-006, T27 §10 S4 and S8 on the interim renderer), on a
 * recording context: a log axis labels its decades and does not draw values ≤ 0 (the summary
 * counts them), soft limits widen, hard limits fix and clip (the summary counts what lies
 * outside), decimals, the axis label level above the plot, and the per-group axes of #69 Part 1:
 * a right axis for the series bound to it (its ticks in its first series' colour), the one axis on
 * the right when every series is, and a log right axis scaling its group only.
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

  it('the first pile of stacked bars stands on the axis’s floor (#883)', () => {
    const style: LineStyle = {
      fill: { opacity: 100, gradient: 'none' },
      stack: { mode: 'normal', group: 'A' },
      draw: 'bars',
    };
    const data = seriesData(one(Array(10).fill(20)), one(Array(10).fill(200), K(2)));
    const h = show(line([LOG10], { style }), data);
    const colour = (key: string): string =>
      seriesPalette.dark[seriesColourIndex({ key, labels: {} })] ?? '';
    const bars = (key: string): number[][] =>
      h
        .layer()
        .calls('fillRect')
        .filter((c) => c.fillStyle.toLowerCase().startsWith(colour(key).toLowerCase()))
        .map((c) => c.args as number[]);
    const [low, high] = [bars(K(1)), bars(K(2))];
    expect(low).toHaveLength(10);
    expect(high).toHaveLength(10);
    const foot = (r: number[] | undefined): number => (r?.[1] ?? NaN) + (r?.[3] ?? NaN);
    // Decades 10 to 1000 on the plot's height: the first pile from its bottom, the second on it.
    expect(foot(low[0])).toBeCloseTo(last(h).plot.y + last(h).plot.height, 6);
    expect(foot(high[0])).toBeCloseTo(low[0]?.[1] ?? NaN, 6);
  });

  it('a linear axis keeps today’s picture (no excluded counts)', () => {
    const h = show(line([AXIS]), seriesData(one(VS)));
    expect(last(h).excluded).toBeUndefined();
  });
});

describe('Canvas 2D charts too small for value labels (#883)', () => {
  const MS = { kind: 'time', base: 'ms' } as const;
  const RIGHT: AxisSpec = { ...AXIS, side: 'right' };
  const at = (cssW: number, spec: VisSpec): Harness => {
    const h = harness(Canvas2DEngine);
    h.frame.setSpec(spec);
    h.frame.setData(seriesData(one([200, 250, 300]), one([310, 320, 330], K(2))));
    h.frame.setTimeWindow(W);
    h.frame.resize(cssW, 240, 1);
    h.flush();
    return h;
  };

  it.each([
    ['a plain axis', {}],
    ['a logarithmic one', { axes: [{ ...AXIS, scale: { kind: 'log', base: 10 } }] }],
    [
      'the axis on the right',
      { axes: [RIGHT], seriesStyle: { [K(1)]: { axis: 'right' }, [K(2)]: { axis: 'right' } } },
    ],
    ['two axes', { axes: [AXIS, RIGHT], seriesStyle: { [K(2)]: { axis: 'right' } } }],
  ] as const)('%s: the plot has the room of the labels', (_, extra) => {
    const spec = line([], { unit: MS, ...extra });
    const small = at(64, spec);
    expect(last(small).plot.width).toBe(44);
    expect(texts(small).filter((x) => x.includes('ms'))).toEqual([]);
    const usual = at(400, spec);
    expect(last(usual).plot.width).toBeLessThan(360);
    expect(texts(usual).some((x) => x.includes('ms'))).toBe(true);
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

  it('decimals fix the tick labels, and the label is drawn level above the plot', () => {
    const h = show(line([{ ...AXIS, decimals: 1, label: 'Requests' }]), seriesData(one(VS)));
    expect(texts(h)).toEqual(expect.arrayContaining(['0.0', '20.0', 'Requests']));
    const title = h
      .layer()
      .calls('fillText')
      .find((c) => c.args[0] === 'Requests');
    // At the frame's left edge, in the title band above the plot.
    expect(title?.args[1]).toBe(8);
    expect(title?.args[2] as number).toBeLessThan(last(h).plot.y);
    expect(h.layer().calls('rotate')).toHaveLength(0);
    // The label's band moves the plot down.
    const plain = show(line([AXIS]), seriesData(one(VS)));
    expect(last(h).plot.y).toBeGreaterThan(last(plain).plot.y);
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
    // The title, level above the plot, right-aligned at its right edge, in the right axis's colour.
    const title = h
      .layer()
      .calls('fillText')
      .find((c) => c.args[0] === 'Latency');
    expect(title?.args[1]).toBe(plot.x + plot.width);
    expect(title?.args[2] as number).toBeLessThan(plot.y);
    const colour = (k: string): string =>
      seriesPalette.dark[seriesColourIndex(seriesFrame(k, [], []))] ?? '';
    expect(title?.fillStyle).toBe(colour(K(2)));
    expect(right.some((c) => c.fillStyle === colour(K(2)))).toBe(true);
    // The left tick labels keep the axis text colour (the engine's `value_labels`).
    const leftLabel = h
      .layer()
      .calls('fillText')
      .find((c) => c.args[0] === '10');
    expect(leftLabel?.fillStyle).not.toBe(colour(K(1)));
  });

  it('a series bound right is drawn on the right scale', () => {
    const h = show(spec, seriesData(a, b));
    const s = last(h);
    // The left axis is the left series' own: 0 to 10.
    expect(s.valueAxis).toEqual({ min: 0, max: 10, manual: false });
  });

  it('a style bound right without a right axis stays on the left (#69 Part 1)', () => {
    const h = show(line([AXIS], { seriesStyle: { [K(2)]: { axis: 'right' } } }), seriesData(a, b));
    expect(last(h).valueAxis).toEqual({ min: 0, max: 1000, manual: false });
  });

  it('every series on the right: the one axis is drawn on the right', () => {
    const r = line([{ ...AXIS, side: 'right' }], {
      seriesStyle: { [K(1)]: { axis: 'right' }, [K(2)]: { axis: 'right' } },
    });
    const h = show(r, seriesData(a, b));
    const plot = last(h).plot;
    const right = h
      .layer()
      .calls('fillText')
      .filter((c) => (c.args[1] as number) > plot.x + plot.width);
    expect(right.map((c) => c.args[0])).toEqual(expect.arrayContaining(['0', '1k']));
    const leftOf = h
      .layer()
      .calls('fillText')
      .filter((c) => (c.args[1] as number) < plot.x && c.args[0] === '1k');
    expect(leftOf).toHaveLength(0);
  });

  it('a log right axis draws its group on its own scale, the left axis unchanged', () => {
    const log = line([AXIS, { ...AXIS, side: 'right', scale: { kind: 'log', base: 10 } }], {
      seriesStyle: { [K(2)]: { axis: 'right' } },
    });
    const h = show(log, seriesData(a, b));
    expect(last(h).valueAxis).toEqual({ min: 0, max: 10, manual: false });
    const plot = last(h).plot;
    const right = h
      .layer()
      .calls('fillText')
      .filter((c) => (c.args[1] as number) > plot.x + plot.width)
      .map((c) => c.args[0]);
    expect(right).toEqual(expect.arrayContaining(['100', '1k']));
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

// #421 (ADR-0071, T27-006): each axis's ticks in its own unit; a band hidden when no left field is
// visible, the hidden series still drawn on the left scale.
describe('Canvas 2D field axes (#421)', () => {
  const VS = [0, 1.25e8, 2.5e8, 5e8, 7.5e8, 1e9, 1.25e9, 1e9, 5e8, 0];
  const labelsBy = (h: Harness) => {
    const plot = last(h).plot;
    const calls = h.layer().calls('fillText');
    const at = (c: (typeof calls)[number]) => ({
      text: c.args[0] as string,
      x: c.args[1] as number,
    });
    return {
      left: calls.map(at).filter((c) => c.x < plot.x && /\d/.test(c.text)),
      right: calls.map(at).filter((c) => c.x > plot.x + plot.width && /\d/.test(c.text)),
    };
  };

  it('left ticks in the left unit, right ticks in the right unit', () => {
    const spec = line(
      [
        { ...AXIS, unit: { kind: 'bits', prefix: 'si' } },
        { ...AXIS, side: 'right', unit: { kind: 'bytes' } },
      ],
      { seriesStyle: { [K(2)]: { axis: 'right' } } },
    );
    const h = show(spec, seriesData(one(VS, K(1)), one(VS, K(2))));
    const { left, right } = labelsBy(h);
    expect(left.length).toBeGreaterThan(1);
    expect(right.length).toBeGreaterThan(1);
    for (const l of left) {
      expect(l.text).toMatch(/b$/);
      expect(l.text).not.toMatch(/B/);
    }
    for (const r of right) {
      expect(r.text).toMatch(/B$/);
      expect(r.text).not.toMatch(/\db$|[kMG]b$/);
    }
  });

  it('every field hidden: no band, no left ticks; mixed: the band and both series', () => {
    const visible = show(line([AXIS]), seriesData(one(VS)));
    const hidden = show(
      line([{ ...AXIS, placement: 'hidden' }], { seriesStyle: { [K(1)]: { axis: 'hidden' } } }),
      seriesData(one(VS)),
    );
    expect(last(hidden).plot.x).toBeLessThan(last(visible).plot.x);
    expect(labelsBy(hidden).left).toEqual([]);
    const mixed = show(
      line([AXIS], { seriesStyle: { [K(1)]: { axis: 'hidden' } } }),
      seriesData(one(VS, K(1)), one(VS, K(2))),
    );
    expect(labelsBy(mixed).left.length).toBeGreaterThan(1);
    expect(last(mixed).seriesShown).toBe(2);
  });
});

describe('Canvas 2D stacks per axis (T27-004, #565)', () => {
  const RIGHT: AxisSpec = { ...AXIS, side: 'right' };
  const flat = (key: string, v: number) => one(Array<number>(10).fill(v), key);
  const stacked = (mode: 'normal' | 'percent', right: readonly string[]) =>
    show(
      line([AXIS, RIGHT], {
        style: { fill: { opacity: 40, gradient: 'none' }, stack: { mode, group: 'A' } },
        seriesStyle: Object.fromEntries(right.map((k) => [k, { axis: 'right' as const }])),
      }),
      seriesData(flat(K(1), 100), flat(K(2), 200), flat(K(3), 4), flat(K(4), 5)),
    );

  it('the series of the right axis pile on their own, never on the left ones', () => {
    // Left 100 + 200 on 0 to 300; right 4 + 5 on 0 to 9 or 10, not 304 and 309.
    const h = stacked('normal', [K(3), K(4)]);
    const s = last(h);
    expect(s.valueAxis?.max).toBe(300);
    const right = h
      .layer()
      .calls('fillText')
      .filter((c) => (c.args[1] as number) > s.plot.x + s.plot.width)
      .map((c) => Number(c.args[0]))
      .filter((v) => Number.isFinite(v));
    expect(Math.max(...right)).toBeGreaterThanOrEqual(8);
    expect(Math.max(...right)).toBeLessThanOrEqual(10);
  });

  it('moving a series to the other axis stacks it anew, with the same data', () => {
    const h = stacked('normal', []);
    expect(last(h).valueAxis?.max).toBeGreaterThanOrEqual(309);
    h.frame.setSpec(
      line([AXIS, RIGHT], {
        style: { fill: { opacity: 40, gradient: 'none' }, stack: { mode: 'normal', group: 'A' } },
        seriesStyle: { [K(2)]: { axis: 'right' } },
      }),
    );
    h.flush();
    expect(last(h).valueAxis?.max).toBeLessThan(200);
  });
});
