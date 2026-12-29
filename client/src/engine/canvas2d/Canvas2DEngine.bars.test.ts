// #849: a bar over time shows a value that existed; only counts of log lines are added up.
import { describe, expect, it } from 'vitest';
import type { FrameData, SelectEvent, VisSpec } from '../api';
import { harness, pointer, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { barFills } from '../../test/barFills';
import { last, xOf, yOf } from '../../test/cameraKit';
import { barSteps, chartGrid, logGrid } from '../../data/step';
import { perStep } from '../../data/perStep';
import { volumePlan } from '../../explore/logsRun';
import { fromRange } from '../../vis/autovis';
import { framePlan } from '../../vis/framePlan';
import { panelUnits } from '../../vis/units';
import type { VolumeResult } from '../../data/decode';
import { contextReducer } from '../../state/contextReducer';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesPalette } from '../../styles/tokens';

const A = '000000000000000a';
const B = '000000000000000b';
const H = 3_600_000;
const BARS: VisSpec = {
  kind: 'bars',
  title: 'T',
  unit: { kind: 'none' },
  stacking: 'normal',
  categoryLabel: 'level',
  categoryOrder: ['a', 'b'],
};
const COUNTS: VisSpec = { ...BARS, counts: true };

function draw(spec: VisSpec, data: FrameData, spanMs: number, widthPx: number) {
  const h = harness(Canvas2DEngine);
  const sel: SelectEvent[] = [];
  h.frame.on('select', (e) => sel.push(e));
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow({ fromMs: 0, toMs: spanMs });
  h.frame.resize(widthPx, 200, 1);
  h.flush();
  return { h, sel, s: last(h) };
}
const one = (n: number, step: number, v: (i: number) => number, key = A, level = 'a') =>
  seriesFrame(
    key,
    Array.from({ length: n }, (_, i) => i * step),
    Array.from({ length: n }, (_, i) => v(i)),
    { level },
  );
/** The drawn bars' heights as values. */
function heights(h: Harness): number[] {
  const s = last(h);
  const px = yOf(s, 0) - yOf(s, 1);
  return barFills(h.layer(), new Set(seriesPalette.dark)).map((b) => b.args[3] / px);
}
function point(h: Harness, type: string, x: number, y: number): void {
  h.canvas.dispatchEvent(
    new PointerEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1, bubbles: true }),
  );
  h.flush();
}

describe('unit:distinct-colours, bars over time (ADR-0095)', () => {
  it('the colours of the spec fill the bars and are in the tooltip’s rows', () => {
    // The keys ask for 2 and 3.
    const data = seriesData(
      one(10, 60_000, () => 10),
      one(10, 60_000, () => 10, B, 'b'),
    );
    const fills = (h: Harness): Set<string> =>
      new Set(barFills(h.layer(), new Set(seriesPalette.dark)).map((b) => b.fillStyle));
    const tint = (...of: number[]): Set<string> =>
      new Set(of.map((i) => seriesPalette.dark[i] ?? ''));
    const rows = (h: Harness, s: ReturnType<typeof last>): unknown => {
      point(h, 'pointermove', xOf(s, 5 * 60_000) + 2, yOf(s, 5));
      return h.hover
        .at(-1)
        ?.rows.map((r) => [r.key, r.colourIndex])
        .sort();
    };
    const usual = draw(BARS, data, 600_000, 600);
    expect(fills(usual.h)).toEqual(tint(2, 3));
    expect(rows(usual.h, usual.s)).toEqual([
      [A, 2],
      [B, 3],
    ]);
    const given = draw({ ...BARS, colours: { [B]: 6 } }, data, 600_000, 600);
    expect(fills(given.h)).toEqual(tint(2, 6));
    expect(rows(given.h, given.s)).toEqual([
      [A, 2],
      [B, 6],
    ]);
  });
});

describe('unit:bars-one-value (#849)', () => {
  it.each([300, 500, 1200].flatMap((w) => [1, 24, 168].map((h) => [w, h] as const)))(
    'a series of 100 is drawn as 100 on %i px over %i h, a bar a step',
    (width, hours) => {
      const step = chartGrid(0, hours * H, width, true)?.stepMs ?? 0;
      const n = (hours * H) / step;
      const { h, s } = draw(BARS, seriesData(one(n, step, () => 100)), hours * H, width);
      expect(s.binned).toBeUndefined();
      expect(s.valueAxis?.max).toBeLessThan(200);
      expect(heights(h)).toHaveLength(n);
      for (const v of heights(h)) expect(v).toBeCloseTo(100, 6);
      expect(s.plot.width / n).toBeGreaterThanOrEqual(4);
    },
  );

  it('1 440 steps on 400 px: still 100, the one step of 500 is seen, and the frame says so', () => {
    const data = seriesData(one(1_440, 60_000, (i) => (i === 701 ? 500 : 100)));
    const { h, sel, s } = draw(BARS, data, 24 * H, 400);
    expect(s.binned?.by).toBe('highest');
    expect(s.binned?.steps).toBeGreaterThan(1);
    expect(s.valueAxis?.max).toBeLessThan(1_000);
    const drawn = heights(h);
    expect(drawn.filter((v) => Math.abs(v - 500) < 1e-6)).toHaveLength(1);
    expect(drawn.filter((v) => Math.abs(v - 100) < 1e-6)).toHaveLength(drawn.length - 1);
    // The pointer and a click say the bar's own value and time.
    const x = xOf(s, 701 * 60_000);
    point(h, 'pointermove', x, yOf(s, 250));
    expect(h.hover.at(-1)).toMatchObject({ tMs: 701 * 60_000, rows: [{ key: A, value: 500 }] });
    point(h, 'pointerdown', x, yOf(s, 250));
    point(h, 'pointerup', x, yOf(s, 250));
    expect(sel.at(-1)?.item).toEqual({ kind: 'point', key: A, tMs: 701 * 60_000, value: 500 });
  });

  it('a stack is one moment, not a mixture', () => {
    // a and b take turns: 10 and 1. A mixture would be 20, every moment is 11.
    const data = seriesData(
      one(1_440, 60_000, (i) => (i % 2 === 0 ? 10 : 1)),
      one(1_440, 60_000, (i) => (i % 2 === 0 ? 1 : 10), B, 'b'),
    );
    const { h, s } = draw(BARS, data, 24 * H, 400);
    expect(s.valueAxis?.max).toBeLessThan(20);
    const bars = heights(h).sort((x, y) => x - y);
    expect(bars[0]).toBeCloseTo(1, 6);
    expect(bars.at(-1)).toBeCloseTo(10, 6);
  });

  it('log counts are added up, evenly: no bar of double height', () => {
    // A little under two steps a bar: one per pixel would give single and double bars.
    const n = 500;
    const { h, sel, s } = draw(COUNTS, seriesData(one(n, 60_000, () => 3)), n * 60_000, 400);
    const steps = s.binned?.steps ?? 0;
    expect(s.binned).toEqual({ steps, by: 'sum' });
    const drawn = heights(h);
    expect(drawn.reduce((a, b) => a + b, 0)).toBeCloseTo(3 * n, 3);
    for (const v of drawn.slice(0, -1)) expect(v).toBeCloseTo(3 * steps, 6);
    const x = xOf(s, 10.5 * steps * 60_000);
    point(h, 'pointermove', x, yOf(s, 1));
    expect(h.hover.at(-1)?.rows[0]?.value).toBe(3 * steps);
    point(h, 'pointerdown', x, yOf(s, 1));
    point(h, 'pointerup', x, yOf(s, 1));
    expect(sel.at(-1)?.item).toMatchObject({ value: 3 * steps });
  });
});

/** A panel from the request on: the step asked for, the answer on that grid, the plan and the chart. */
const M = 60_000;
const T0 = Date.UTC(2026, 0, 5) + 7 * M + 13_000;
const EMPTY = { truncated: false, warnings: [], infos: [], queryId: null, dataAgeMs: null, readCache: null, readCacheThroughMs: null }; // prettier-ignore
function panelOf(
  query: string | null,
  hours: number,
  width: number,
  value: (tMs: number, stepMs: number) => number,
) {
  const w = { fromMs: T0, toMs: T0 + hours * H };
  const g =
    query === null
      ? logGrid(w.fromMs, w.toMs, barSteps(width))
      : chartGrid(w.fromMs, w.toMs, width, perStep(query, 'promql'));
  if (g === null) throw new Error('no grid');
  const n = Math.round((g.endMs - g.startMs) / g.stepMs) + 1;
  const ts = Float64Array.from({ length: n }, (_, i) => g.startMs + i * g.stepMs);
  const series = [{ key: A, labels: { level: 'error' }, timestamps: ts, values: ts.map((t) => value(t, g.stepMs)) }]; // prettier-ignore
  const r = { stepMs: g.stepMs, startMs: g.startMs, endMs: g.endMs, series, completeness: EMPTY };
  const plan =
    query === null
      ? volumePlan(r as unknown as VolumeResult)
      : framePlan('bars', fromRange(r), { isolatedKey: null, title: 'T', units: panelUnits(undefined, 'bars', false) }); // prettier-ignore
  if (plan.spec === null || plan.data === null) throw new Error('no plan');
  const h = harness(Canvas2DEngine);
  const sel: SelectEvent[] = [];
  h.frame.on('select', (e) => sel.push(e));
  h.frame.setSpec(plan.spec);
  h.frame.setData(plan.data);
  h.frame.setTimeWindow(w);
  h.frame.resize(width, 200, 1);
  h.flush();
  return { h, sel, s: last(h), stepMs: g.stepMs, w };
}
/** The server's count of lines at t: those of (t − step, t]. */
const lines = (at: readonly number[]) => (t: number, step: number) =>
  at.filter((x) => x > t - step && x <= t).length;

/** A drag with the right button from x0 to x1. */
function brush(h: Harness, x0: number, x1: number, y: number): void {
  const right = { button: 2, buttons: 2 };
  pointer(h.canvas, 'pointerdown', x0, y, right);
  pointer(h.canvas, 'pointermove', (x0 + x1) / 2, y, right);
  pointer(h.canvas, 'pointerup', x1, y, right);
  h.flush();
}

describe('unit:bars-step-end (#849): a bar stands over the step that ends at its point', () => {
  it.each([
    [1, 300],
    [24, 300],
    [168, 500],
    [168, 1200],
  ] as const)(
    'a volume over %i h on %i px has every line but the first bar’s part before the window',
    (hours, width) => {
      const from = T0 - 7 * H;
      const at = Array.from({ length: 5_000 }, (_, i) => from + (i * (hours + 7) * H) / 5_000);
      const { h, stepMs, w } = panelOf(null, hours, width, lines(at));
      const drawn = heights(h).reduce((a, b) => a + b, 0);
      const inside = at.filter((x) => x > w.fromMs && x <= w.toMs).length;
      const first = Math.floor(w.fromMs / stepMs) * stepMs;
      const before = at.filter((x) => x > first && x <= w.fromMs).length;
      expect(drawn).toBeCloseTo(inside + before, 2);
    },
  );

  it('a burst just before now is seen, and a brush over its bar has its lines', () => {
    const burst = T0 + 168 * H - 102 * M;
    const { h, sel, stepMs } = panelOf(null, 168, 500, lines(Array.from({ length: 500 }, () => burst))); // prettier-ignore
    const bars = barFills(h.layer(), new Set(seriesPalette.dark));
    expect(bars).toHaveLength(1);
    const [x = 0, y = 0, bw = 0] = bars[0]?.args ?? [];
    h.canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: x + bw / 2, clientY: y + 20, button: 0, pointerId: 1, bubbles: true })); // prettier-ignore
    h.canvas.dispatchEvent(new PointerEvent('pointerup', { clientX: x + bw / 2, clientY: y + 20, button: 0, pointerId: 1, bubbles: true })); // prettier-ignore
    h.flush();
    // The volume's bar has the time its step begins.
    const item = sel.at(-1)?.item;
    if (item?.kind !== 'point') throw new Error('no bar');
    expect(item.value).toBe(500);
    expect(item.tMs).toBeLessThan(burst);
    expect(item.tMs + stepMs).toBeGreaterThanOrEqual(burst);
    brush(h, x, x + bw, y + 20);
    const b = h.brush.at(-1);
    expect(b?.fromMs).toBeLessThan(burst);
    expect(b?.toMs).toBeGreaterThanOrEqual(burst);
  });

  it('the newest value of a gauge has a bar, which says the value’s own time', () => {
    const { h, s, stepMs } = panelOf('temperature', 24, 500, (t) => (t >= T0 + 24 * H ? 500 : 100));
    const x = s.plot.x + s.plot.width - 1;
    expect(heights(h).filter((v) => v > 499)).toHaveLength(1);
    point(h, 'pointermove', x, yOf(s, 50));
    const e = h.hover.at(-1);
    expect(e).toMatchObject({ rows: [{ value: 500 }] });
    const t = e !== null && e !== undefined && 'tMs' in e ? (e.tMs ?? NaN) : NaN;
    expect(t).toBe(Math.ceil((T0 + 24 * H) / stepMs) * stepMs);
    // The crosshair stays in the plot.
    expect(e !== null && e !== undefined && 'xCss' in e ? e.xCss : NaN).toBeLessThanOrEqual(s.plot.x + s.plot.width); // prettier-ignore
  });

  it.each([
    [24, 500, 1],
    [24, 300, 2],
    [6, 500, 1],
    [168, 500, 10],
  ] as const)(
    'asked for over %i h on %i px, a gauge’s peak of %i min among 100s is seen, whenever it is',
    (hours, width, minutes) => {
      for (const at of [0.137, 0.5, 0.871]) {
        const p = Math.floor((T0 + at * hours * H) / M) * M;
        const { h, s } = panelOf('temperature', hours, width, (t) => (t >= p && t < p + minutes * M ? 500 : 100)); // prettier-ignore
        expect(heights(h).filter((v) => Math.abs(v - 500) < 1e-6)).toHaveLength(1);
        expect(s.binned?.by).toBe('highest');
        expect(s.max).toBe(500);
      }
    },
  );

  it('a query whose window grows with the step has a bar a step', () => {
    const { h, s, stepMs } = panelOf('rate(x[$__rate_interval])', 24, 500, () => 100);
    expect(stepMs).toBe(15 * M);
    expect(s.binned).toBeUndefined();
    expect(heights(h).every((v) => Math.abs(v - 100) < 1e-6)).toBe(true);
  });

  it('a stack with negative values has an axis its bars fit', () => {
    const n = 1_440;
    const data = seriesData(
      one(n, M, (i) => (i === 700 ? 10 : 1)),
      one(n, M, () => -9, B, 'b'),
    );
    const { h, s } = draw(BARS, data, 24 * H, 400);
    expect(Math.max(...heights(h))).toBeCloseTo(10, 6);
    expect(s.valueAxis?.max).toBeGreaterThanOrEqual(10);
  });
});

describe('a drag over bars selects them whole (#855)', () => {
  const NOW = Date.UTC(2026, 10, 19, 12, 37, 20);
  /** Bars of `step` over [from, to], and a drag between two times, `dx` px off each. */
  function drag(spec: VisSpec, step: number, w: { fromMs: number; toMs: number }, width: number) {
    const h = harness(Canvas2DEngine);
    const first = Math.floor(w.fromMs / step) * step;
    const ts = Array.from(
      { length: Math.ceil((w.toMs - first) / step) },
      (_, i) => first + i * step,
    );
    h.frame.setSpec(spec.kind === 'bars' ? { ...spec, stepMs: step } : spec);
    h.frame.setData(
      seriesData(
        seriesFrame(
          A,
          ts,
          ts.map(() => 5),
          { level: 'a' },
        ),
      ),
    );
    h.frame.setTimeWindow(w);
    h.frame.resize(width, 200, 1);
    h.flush();
    const s = last(h);
    const y = s.plot.y + s.plot.height / 2;
    return {
      ts,
      plot: s.plot,
      over: (a: number, b: number, dx = 0) => {
        const n = h.brush.length;
        const o = { button: 2, buttons: 2 };
        const x0 = Math.max(xOf(s, a), s.plot.x) + dx;
        const x1 = Math.min(xOf(s, b), s.plot.x + s.plot.width) - dx;
        pointer(h.canvas, 'pointerdown', x0, y, o);
        pointer(h.canvas, 'pointermove', x1, y, o);
        pointer(h.canvas, 'pointerup', x1, y, o);
        h.flush();
        const e = h.brush.length > n ? h.brush.at(-1) : undefined;
        return e === undefined ? null : [e.fromMs, e.toMs];
      },
    };
  }

  it.each(
    [300, 500, 800, 1200].flatMap((w) =>
      [1, 24, 168].flatMap((hours) =>
        (['metric', 'log'] as const).map((of) => [of, w, hours] as const),
      ),
    ),
  )('one bar, or three, of a %s on %i px over %i h', (of, width, hours) => {
    const w = { fromMs: NOW - hours * H, toMs: NOW };
    const grid = of === 'log' ? logGrid : null;
    const step =
      (grid === null
        ? chartGrid(w.fromMs, w.toMs, width, true)
        : grid(w.fromMs, w.toMs, barSteps(width))
      )?.stepMs ?? 0;
    const d = drag(of === 'log' ? COUNTS : BARS, step, w, width);
    const px = (step / (w.toMs - w.fromMs)) * d.plot.width;
    expect(px).toBeGreaterThanOrEqual(4);
    for (const t of d.ts) {
      const seen = Math.min(t + step, w.toMs) - Math.max(t, w.fromMs);
      // A drag is 4 px or more, so a bar the window cuts to less can't be dragged over alone.
      const wide = (seen / step) * px;
      const end = Math.min(t + step, w.toMs);
      if (wide >= 4.01) expect(d.over(t, t + step)).toEqual([t, end]);
      if (wide >= 8) expect(d.over(t, t + step, 0.2 * wide)).toEqual([t, end]);
      if (t + 3 * step <= w.toMs) expect(d.over(t, t + 3 * step)).toEqual([t, t + 3 * step]);
    }
  });

  it.each([1, 3])('the newest %i of a range up to now: the page shows no older bar', (n) => {
    const now = Date.UTC(2026, 10, 19, 12, 50);
    const first = Date.UTC(2026, 10, 19, 12) - (n - 1) * 2 * H;
    const d = drag(BARS, 2 * H, { fromMs: now - 168 * H, toMs: now }, 500);
    // The newest bar is under 4 px: the drag starts in the older one, nearer to its end.
    const span = d.over(first - (50 / 60) * H, now);
    expect(span).toEqual([first, now]);
    const next = contextReducer(
      { from: 'now-7d', to: 'now', refresh: 'off' },
      { type: 'chartWindow', fromMs: span?.[0] ?? 0, toMs: span?.[1] ?? 0 },
      { nowMs: now, timeZone: 'UTC' },
    );
    expect([next.from, next.to].map((x) => Date.parse(x))).toEqual([first, now]);
  });

  it('a drag inside a wide bar selects that bar, not nothing', () => {
    const d = drag(BARS, H, { fromMs: 0, toMs: 6 * H }, 800);
    expect(d.over(2.1 * H, 2.4 * H)).toEqual([2 * H, 3 * H]);
    expect(d.over(2.6 * H, 3.9 * H)).toEqual([3 * H, 4 * H]);
  });

  it('merged bars, bars of an unknown step and lines snap to the unit of time', () => {
    const week = { fromMs: 0, toMs: 168 * H };
    // 2 h steps are 6 px and the unit is 3 h; steps of 10 min are merged.
    expect(drag(BARS, H / 6, week, 500).over(10 * H, 16 * H)).toEqual([9 * H, 15 * H]);
    const line: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };
    expect(drag(line, 2 * H, week, 500).over(10 * H, 16 * H)).toEqual([9 * H, 15 * H]);
  });
});
