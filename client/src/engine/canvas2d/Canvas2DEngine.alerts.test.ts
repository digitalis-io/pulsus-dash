// A board panel's alerts in the Canvas 2D line layer (#526 part B §3.2; T27-013 (c), T27-009 (c)):
// the tint and range areas behind the series (before the first stroke), nothing at all without
// them, and the problem series stroked again after every other series on its drawn geometry (the
// fills, the stack and the first strokes unchanged), never under a hover emphasis.
import { describe, expect, it } from 'vitest';
import { opacity, size } from '../../styles/tokens';
import type { AlertPaint, FrameData, FrameSummary, VisSpec } from '../api';
import { harness, seriesData, seriesFrame } from '../../test/engineHarness';
import type { RecordedOp } from '../../test/recordingContext';
import { Canvas2DEngine } from './Canvas2DEngine';
import { drawLayer, type LineReveal } from './draw';
import { recordingContext } from '../../test/recordingContext';
import { seriesColourIndex, themeColours } from './palette';

const K = ['00000000000000a1', '00000000000000a2', '00000000000000a3'] as const;
const C = themeColours('dark');
const colourOf = (key: string): string => C.series[seriesColourIndex({ key, labels: {} })] ?? '';
const TS = Array.from({ length: 61 }, (_, i) => i * 1000);
const DATA = seriesData(
  ...K.map((k, j) =>
    seriesFrame(
      k,
      TS,
      TS.map((t) => 10 * (3 - j) + Math.sin(t / 5000)),
    ),
  ),
);
const NO_ALERTS: AlertPaint = { tint: [], areas: [], laneRows: 0, problem: [] };

const line = (extra: Partial<Extract<VisSpec, { kind: 'line' }>> = {}): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  ...extra,
});

function ops(spec: VisSpec, emphasis: string | null = null): RecordedOp[] {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(spec);
  h.frame.setData(DATA);
  h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
  h.frame.resize(400, 200, 1);
  h.flush();
  if (emphasis !== null) {
    // The emphasised frame alone.
    h.layer().clearOps();
    h.frame.setEmphasis?.(emphasis);
    h.flush();
  }
  return [...h.layer().ops];
}

const strokes = (o: readonly RecordedOp[]) =>
  o.filter((x) => x.op === 'stroke').map((x) => [x.strokeStyle, x.lineWidth, x.globalAlpha]);
const fills = (o: readonly RecordedOp[]) =>
  o.filter((x) => x.op === 'fill').map((x) => [x.fillStyle, x.path, x.globalAlpha]);

describe('under before series', () => {
  it('the tint and the areas are filled before the first series stroke', () => {
    const o = ops(
      line({
        alerts: {
          ...NO_ALERTS,
          tint: [{ fromMs: 10_000, toMs: 20_000, state: 'failing' }],
          areas: [{ lo: 5, hi: 15, state: 'watch' }],
        },
      }),
    );
    const tint = o.findIndex(
      (x) =>
        x.op === 'fillRect' &&
        x.fillStyle === C.state.failing &&
        x.globalAlpha === opacity['alert-span'],
    );
    const area = o.findIndex(
      (x) =>
        x.op === 'fillRect' &&
        x.fillStyle === C.state.watch &&
        x.globalAlpha === opacity['alert-band'],
    );
    const first = o.findIndex(
      (x) => x.op === 'stroke' && K.some((k) => x.strokeStyle === colourOf(k)),
    );
    expect(tint).toBeGreaterThanOrEqual(0);
    expect(area).toBeGreaterThanOrEqual(0);
    expect(area).toBeLessThan(tint);
    expect(tint).toBeLessThan(first);
  });

  it('no alerts (or empty ones): the calls of today', () => {
    expect(ops(line({ alerts: NO_ALERTS }))).toEqual(ops(line()));
  });
});

describe('problem pass', () => {
  const cases: [string, Partial<Extract<VisSpec, { kind: 'line' }>>][] = [
    ['(a) unstacked', {}],
    [
      '(b) stack: normal',
      {
        style: { fill: { opacity: 40, gradient: 'none' }, stack: { mode: 'normal', group: 'A' } },
      },
    ],
    [
      '(c) a per-series stack group',
      {
        style: { fill: { opacity: 40, gradient: 'none' }, stack: { mode: 'normal', group: 'A' } },
        seriesStyle: {
          [K[1]]: {
            own: {
              fill: { opacity: 40, gradient: 'none' },
              stack: { mode: 'normal', group: 'B' },
            },
          },
        },
      },
    ],
  ];

  for (const [name, extra] of cases) {
    it(`${name}: the fills and first strokes unchanged, the problem series stroked again last`, () => {
      const plain = ops(line(extra));
      const marked = ops(line({ ...extra, alerts: { ...NO_ALERTS, problem: [K[0]] } }));
      expect(fills(marked)).toEqual(fills(plain));
      const a = strokes(plain);
      const b = strokes(marked);
      expect(b.slice(0, a.length)).toEqual(a);
      const extraStrokes = b.slice(a.length);
      expect(extraStrokes.length).toBeGreaterThan(0);
      expect(extraStrokes.every(([c]) => c === colourOf(K[0]))).toBe(true);
    });
  }

  it('(d) a hover emphasis: no extra pass', () => {
    const plain = ops(line(), K[1]);
    const marked = ops(line({ alerts: { ...NO_ALERTS, problem: [K[0]] } }), K[1]);
    expect(strokes(marked)).toEqual(strokes(plain));
  });
});

describe('problem pass: transient frames (r1 #1)', () => {
  const layer = (spec: VisSpec, reveal: LineReveal | null): RecordedOp[] => {
    const ctx = recordingContext();
    drawLayer({
      ctx,
      spec,
      data: DATA,
      window: { fromMs: 0, toMs: 60_000 },
      cssW: 400,
      cssH: 200,
      timeZone: 'UTC',
      colours: C,
      valueRange: null,
      band: null,
      minBand: 0,
      reveal,
    });
    return [...ctx.ops];
  };
  const prev = DATA.kind === 'series' ? DATA.series : [];
  const marked = line({ alerts: { ...NO_ALERTS, problem: [K[0]] } });

  it('a crossfade (the reveal past the plot, the previous data fading) draws no pass', () => {
    const fade: LineReveal = { x: 10_000, head: false, prev, prevAlpha: 0.5 };
    expect(strokes(layer(marked, fade))).toEqual(strokes(layer(line(), fade)));
  });

  it('a sweep draws no pass; the settled frame does', () => {
    const sweep: LineReveal = { x: 200, head: true, prev, prevAlpha: 1 };
    expect(strokes(layer(marked, sweep))).toEqual(strokes(layer(line(), sweep)));
    expect(strokes(layer(marked, null)).length).toBeGreaterThan(
      strokes(layer(line(), null)).length,
    );
  });
});

// #793, #646: time buckets have the line's time axis, so the same tint and lanes.
describe('bars', () => {
  const bars = (alerts?: AlertPaint): VisSpec => ({
    kind: 'bars',
    title: 'T',
    unit: { kind: 'none' },
    stacking: 'normal',
    categoryLabel: '',
    categoryOrder: [],
    ...(alerts === undefined ? {} : { alerts }),
  });

  it('the tint is filled behind the bars, over the plot that its lanes leave', () => {
    const tint = [{ fromMs: 10_000, toMs: 20_000, state: 'failing' as const }];
    const o = ops(bars({ ...NO_ALERTS, tint, laneRows: 2 }));
    const at = o.findIndex((x) => x.op === 'fillRect' && x.fillStyle === C.state.failing);
    const first = o.findIndex((x) => x.op !== 'fillRect' && x.op === 'fill');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(o[at]?.globalAlpha).toBe(opacity['alert-span']);
    if (first >= 0) expect(at).toBeLessThan(first);
    // Two lanes of 4 px, 1 px between and under them.
    const height = (spec: VisSpec): number => {
      const h = harness(Canvas2DEngine);
      let plot = 0;
      h.frame.on('a11y', (e) => {
        plot = e.plot.height;
      });
      h.frame.setSpec(spec);
      h.frame.setData(DATA);
      h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
      h.frame.resize(400, 200, 1);
      h.flush();
      return plot;
    };
    expect(height(bars()) - height(bars({ ...NO_ALERTS, laneRows: 2 }))).toBe(11);
  });

  // Bars that are sums are on another axis than the condition's; a bar that is its highest step is not (#849).
  it.each([
    ['a bar a step', 60, false, undefined, 1],
    ['each bar its highest step', 1440, false, 'highest', 1],
    ['each bar a sum of counts', 1440, true, 'sum', 0],
  ])(
    '%s: the summary says so, and areas are drawn unless it is a sum',
    (_, n, counts, by, areas) => {
      const h = harness(Canvas2DEngine);
      const ts = Array.from({ length: n }, (_x, k) => (k * 60_000) / n);
      const spec = bars({ ...NO_ALERTS, areas: [{ lo: 5, hi: 15, state: 'watch' }] });
      h.frame.setSpec(counts ? ({ ...spec, counts } as VisSpec) : spec);
      h.frame.setData(seriesData(seriesFrame(K[0], ts, ts.map(() => 100)))); // prettier-ignore
      h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
      h.frame.resize(400, 200, 1);
      h.flush();
      expect(h.a11y.at(-1)?.binned?.by).toBe(by);
      const drawn = h.layer().ops.filter((x) => x.op === 'fillRect' && x.fillStyle === C.state.watch); // prettier-ignore
      expect(drawn).toHaveLength(areas);
    },
  );

  it('without alerts nothing changes', () => {
    expect(ops(bars(NO_ALERTS))).toEqual(ops(bars()));
  });
});

// #856: kinds whose whole plot is cells. The marks and lanes have a band under the plot; nothing lies over a cell.
describe('cells', () => {
  const none = { kind: 'none' } as const;
  const TINT = [{ fromMs: 10_000, toMs: 40_000, state: 'failing' as const }];
  const lanes = (laneRows: number, tint: AlertPaint['tint'] = []): AlertPaint => ({
    ...NO_ALERTS,
    tint,
    laneRows,
  });
  const heatmap = (alerts?: AlertPaint): VisSpec => ({
    kind: 'heatmap',
    title: 'T',
    unit: none,
    countUnit: none,
    ...(alerts === undefined ? {} : { alerts }),
  });
  const states = (alerts?: AlertPaint): VisSpec => ({
    kind: 'stateTimeline',
    title: 'T',
    unit: none,
    mappings: [
      { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
    ],
    showValues: 'auto',
    rowHeight: 0.9,
    perPage: 20,
    ...(alerts === undefined ? {} : { alerts }),
  });
  /** Six columns of three buckets; every other cell is empty. */
  const CELLS: FrameData = {
    kind: 'heatmap',
    heatmap: {
      timestamps: Float64Array.from([0, 1, 2, 3, 4, 5], (k) => k * 10_000),
      bounds: Float64Array.from([1, 2, 4]),
      counts: Float64Array.from({ length: 18 }, (_, k) => (k % 2) * (k + 1)),
    },
  };
  const NO_CELLS: FrameData = {
    kind: 'heatmap',
    heatmap: {
      timestamps: new Float64Array(0),
      bounds: new Float64Array(0),
      counts: new Float64Array(0),
    },
  };
  const rows = (n: number): FrameData =>
    seriesData(
      ...Array.from({ length: n }, (_, k) =>
        seriesFrame(
          `00000000000000b${String(k)}`,
          TS,
          TS.map(() => 0),
        ),
      ),
    );
  function draw(spec: VisSpec, data: FrameData, cssH = 200) {
    const h = harness(Canvas2DEngine);
    h.frame.setSpec(spec);
    h.frame.setData(data);
    h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
    h.frame.resize(400, cssH, 1);
    h.flush();
    const s = h.a11y.at(-1) as FrameSummary;
    const ops = [...h.layer().ops];
    const ticks = ops.filter(
      (o) => o.op === 'fillRect' && o.args[2] === 1 && o.args[3] === size['chart-tick'],
    );
    return { s, ops, ticks: new Set(ticks.map((o) => o.args[1])) };
  }
  const ramp = (o: readonly RecordedOp[]) =>
    o.filter((x) => x.op === 'fillRect' && C.ramp.includes(x.fillStyle));
  const tinted = (o: readonly RecordedOp[]): number =>
    o.findIndex((x) => x.op === 'fillRect' && x.globalAlpha === opacity['alert-span']);
  /** What the frame leaves around the plot: the height at which the cells have `room`. */
  const around = (spec: VisSpec, data: FrameData): number => 200 - draw(spec, data).s.plot.height;

  it('heatmap: the tint lies behind the cells and the ticks start under the band', () => {
    const plain = draw(heatmap(), CELLS);
    const { s, ops: o, ticks } = draw(heatmap(lanes(1, TINT)), CELLS);
    expect(tinted(o)).toBeGreaterThanOrEqual(0);
    expect(tinted(o)).toBeLessThan(o.indexOf(ramp(o)[0] as RecordedOp));
    // A cell has its own colour, whole.
    const paint = (x: readonly RecordedOp[]) => ramp(x).map((c) => [c.fillStyle, c.globalAlpha]);
    expect(paint(o)).toEqual(paint(plain.ops));
    expect(paint(o).length).toBe(9);
    expect(plain.s.plot.height - s.plot.height).toBe(18);
    expect(s.alertBand).toBe(18);
    expect([...ticks]).toEqual([s.plot.y + s.plot.height + 18]);
    // Every cell lies in the shorter plot.
    for (const c of ramp(o)) {
      expect(Number(c.args[1]) + Number(c.args[3])).toBeLessThanOrEqual(
        s.plot.y + s.plot.height + 0.01,
      );
    }
  });

  it('an empty heatmap has its tint and band', () => {
    const { s, ops: o } = draw(heatmap(lanes(1, TINT)), NO_CELLS);
    expect(tinted(o)).toBeGreaterThanOrEqual(0);
    expect(s.alertBand).toBe(18);
  });

  it('state timeline: rows shrink before they move to another page; no tint', () => {
    const extra = around(states(), rows(8));
    // Five rows of 28 px that just fill the panel.
    const at28 = extra + 5 * 28;
    expect(draw(states(), rows(5), at28).s.plot.height).toBe(140);
    const one = draw(states(lanes(1)), rows(5), at28);
    expect(one.s).toMatchObject({ alertBand: 18, states: { rows: 5, pages: 1 } });
    expect(one.s.plot.height).toBeCloseTo(122);
    expect([...one.ticks]).toEqual([one.s.plot.y + one.s.plot.height + 18]);
    expect(tinted(one.ops)).toBe(-1);
    // At 16 px they can't shrink.
    const at16 = extra + 5 * 16;
    expect(draw(states(), rows(5), at16).s.states?.pages).toBe(1);
    expect(draw(states(lanes(1)), rows(5), at16).s.states).toMatchObject({ rows: 3, pages: 2 });
    // The band is under the last row, though the rows don't fill the panel.
    const few = draw(states(lanes(1)), rows(2));
    expect(few.s.plot.height).toBe(56);
    expect([...few.ticks]).toEqual([few.s.plot.y + 56 + 18]);
  });

  it('a low panel keeps its cells', () => {
    for (const [spec, data] of [
      [heatmap, CELLS],
      [states, rows(5)],
    ] as const) {
      const cssH = around(spec(), spec === heatmap ? data : rows(8)) + 60;
      const { s, ticks } = draw(spec(lanes(1)), data, cssH);
      expect(s.alertBand).toBe(0);
      expect(s.plot).toEqual(draw(spec(), data, cssH).s.plot);
      expect([...ticks]).toEqual([s.plot.y + s.plot.height]);
    }
  });

  it('a timeline of few rows needs no more than they do (plan review r1 finding 2)', () => {
    const cssH = around(states(), rows(8)) + 58;
    const two = draw(states(lanes(1)), rows(2), cssH).s;
    expect(two).toMatchObject({ alertBand: 18, states: { rows: 2, pages: 1 } });
    expect(two.plot.height).toBe(40);
    expect(draw(states(lanes(1)), rows(3), cssH).s.alertBand).toBe(0);
  });

  it('without alerts nothing changes', () => {
    for (const [spec, data] of [
      [heatmap, CELLS],
      [states, rows(3)],
    ] as const) {
      const plain = draw(spec(), data);
      expect(plain.s).not.toHaveProperty('alertBand');
      expect(draw(spec(NO_ALERTS), data).ops).toEqual(plain.ops);
    }
  });
});
