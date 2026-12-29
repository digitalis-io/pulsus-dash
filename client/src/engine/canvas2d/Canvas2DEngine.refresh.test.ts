/**
 * The refresh follow's other kinds on Canvas 2D (after #398): a stat tile counts to its new number
 * over `FOLLOW_MS` and its sparkline glides with the window (and runs on to the samples past the
 * tile's edges); a refresh of a fixed range (a `follow` to the same window) eases the value axis and
 * crossfades the changed points; the line's area runs to the plot's edges with the line. Nothing
 * moves while the pointer rests on the tile; without a follow the stat cuts.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, StatTile, TimeWindow, VisSpec } from '../api';
import { EMPTY_COVERAGE } from '../../data/frames';
import { FOLLOW_MS } from '../controller/morph';
import { Canvas2DEngine } from './Canvas2DEngine';
import {
  harness,
  LINE_NONE,
  pointer,
  seriesData,
  seriesFrame,
  shownNow,
  type Harness,
} from '../../test/engineHarness';

const K = '00000000000000a1';
const H = 3_600_000;
const M = 60_000;
const W0: TimeWindow = { fromMs: 0, toMs: H };
/** W0 moved forward by a 10 min refresh. */
const WF: TimeWindow = { fromMs: 10 * M, toMs: H + 10 * M };
const STAT: VisSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' } };
const AREA: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' }, area: true };

/** Samples every minute over [−2 h, 6 h]: `v` at each, `v + ramp · i` when `ramp` is set. */
const flat = (v: number, ramp = 0): FrameData => {
  const ts = Array.from({ length: 481 }, (_, i) => -2 * H + i * M);
  return seriesData(
    seriesFrame(
      K,
      ts,
      ts.map((_, i) => v + ramp * (i % 7)),
    ),
  );
};

function start(spec: VisSpec, data: FrameData, size: readonly [number, number]): Harness {
  const h = harness(Canvas2DEngine, { clockNow: true });
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow(W0);
  h.frame.resize(size[0], size[1], 1);
  h.flush();
  return h;
}

/** The window on screen: a glide frame's (ADR-0054), else the last summary's. */
const win = (h: Harness): TimeWindow => {
  const s = shownNow(h);
  return { fromMs: s.fromMs, toMs: s.toMs };
};

const between = (w: TimeWindow): boolean =>
  w.fromMs > W0.fromMs && w.fromMs < WF.fromMs && w.toMs - w.fromMs === H;

/**
 * Where the frames since the last clear drew their layer: the layer cache, or (a follow's motion
 * frame and the layer frames after it, ADR-0054) straight onto the visible canvas.
 */
const marks = (h: Harness) => (h.layer().ops.length > 0 ? h.layer() : h.visible());

/** The stat's number as drawn in the last layer pass (its glyphs joined). */
function shown(h: Harness): string {
  h.layer().clearOps();
  h.visible().clearOps();
  h.frame.setSelection({ keys: ['redraw'], fromMs: null, toMs: null });
  h.frame.setSelection(null);
  h.flush();
  // The last layer pass only (one starts with its `setTransform`): a running tween draws on. On
  // the visible canvas the blit's `setTransform` follows it.
  const direct = h.layer().ops.length === 0;
  const ops = marks(h).ops;
  let from = ops.length - 1;
  while (from > 0 && ops[from]?.op !== 'setTransform') from--;
  if (direct) {
    from--;
    while (from > 0 && ops[from]?.op !== 'setTransform') from--;
  }
  return ops
    .slice(from)
    .filter((o) => o.op === 'fillText' && o.font.startsWith('700 '))
    .map((o) => String(o.args[0]))
    .join('');
}

/** The x of every path point drawn in the last layer pass. */
const pathXs = (h: Harness): number[] =>
  ['moveTo', 'lineTo'].flatMap((op) =>
    h
      .layer()
      .calls(op)
      .map((o) => (o.args as number[])[0] ?? NaN),
  );

/** Two stat tiles (a grid) over `flat`'s samples. */
const grid = (v: number): FrameData => {
  const ts = Array.from({ length: 481 }, (_, i) => -2 * H + i * M);
  const tiles: StatTile[] = ['00000000000000b1', '00000000000000b2'].map((key) => ({
    key,
    labels: {},
    name: key,
    value: v,
    state: null,
    baseline: null,
    anomaly: null,
    spark: { timestamps: new Float64Array(ts), values: new Float64Array(ts.map(() => v)) },
  }));
  return { kind: 'stats', tiles, coverage: { ...EMPTY_COVERAGE, total: 2, drawn: 2 } };
};

describe('refresh follow, stat and fixed ranges, Canvas 2D', () => {
  it('stat counts', () => {
    const h = start(STAT, flat(100), [300, 160]);
    expect(shown(h)).toBe('100');
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(200));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    const mid = Number(shown(h));
    // On the way: a whole number between the two (both ends are whole).
    expect(mid).toBeGreaterThan(100);
    expect(mid).toBeLessThan(200);
    expect(Number.isInteger(mid)).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(shown(h)).toBe('200');
    expect(h.queued()).toBe(0);
  });

  it('a mapped value is not counted: its text is there at once (#423)', () => {
    const one = (v: number): FrameData => {
      const g = grid(v);
      return g.kind === 'stats' ? { ...g, tiles: g.tiles.slice(0, 1) } : g;
    };
    const text = (value: number, to: string) =>
      ({ match: { kind: 'value', value }, text: to }) as const;
    const busy = { match: { kind: 'range', gt: 20, lt: 180 }, text: 'busy' } as const;
    const spec: VisSpec = {
      ...STAT,
      fieldFormat: {
        '00000000000000b1': {
          unit: { kind: 'none' },
          decimals: null,
          noValue: null,
          mappings: [text(0, 'DOWN'), text(1, 'UP'), busy],
        },
      },
    };
    const during = (from: number, to: number): string[] => {
      const h = start(spec, one(from), [300, 160]);
      h.frame.setTimeWindow(WF, 'follow');
      h.frame.setData(one(to));
      h.flush();
      const seen: string[] = [];
      for (let k = 0; k < 8; k++) {
        h.advance(FOLLOW_MS / 8);
        seen.push(shown(h));
      }
      return seen;
    };
    expect(new Set(during(0, 1))).toEqual(new Set(['UP']));
    expect(new Set(during(1, 0))).toEqual(new Set(['DOWN']));
    expect(new Set(during(200, 0))).toEqual(new Set(['DOWN']));
    expect(new Set(during(0, 200))).toEqual(new Set(['200']));
    // Between two numbers it counts, and says nothing of the values that it only passes.
    const on = during(10, 200);
    expect(on.at(-1)).toBe('200');
    expect(new Set(on).size).toBeGreaterThan(2);
    expect(on.every((x) => /^\d+$/.test(x))).toBe(true);
  });

  it('stat cuts without a follow', () => {
    const h = start(STAT, flat(100), [300, 160]);
    h.frame.setTimeWindow(WF);
    h.frame.setData(flat(200));
    h.flush();
    expect(shown(h)).toBe('200');
  });

  it('stat counts in place', () => {
    // A fixed range's refresh: the same window, as a follow.
    const h = start(STAT, flat(100), [300, 160]);
    h.frame.setTimeWindow(W0, 'follow');
    h.frame.setData(flat(200));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    const mid = Number(shown(h));
    expect(mid).toBeGreaterThan(100);
    expect(mid).toBeLessThan(200);
    expect(win(h)).toEqual(W0);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(shown(h)).toBe('200');
  });

  it('stat sparkline glides', () => {
    const h = start(STAT, flat(100, 5), [300, 160]);
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(100, 5));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(win(h)).toEqual(WF);
  });

  it('stat grid glides with its data', () => {
    // A grid of tiles: its refresh's data lets the follow go at once (with the board's other
    // charts), not at the controller's hold.
    const h = start(STAT, grid(100), [600, 160]);
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(grid(200));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(win(h)).toEqual(WF);
  });

  it('stat sparkline edges', () => {
    // Samples every 15 min: none at the window's ends, one past each.
    const ts = [-30, -15, 0, 15, 30, 45, 60, 75].map((m) => m * M);
    const h = harness(Canvas2DEngine, { clockNow: true });
    h.frame.setSpec(STAT);
    h.frame.setData(seriesData(seriesFrame(K, ts, [1, 2, 3, 4, 5, 6, 7, 8])));
    h.frame.setTimeWindow({ fromMs: 5 * M, toMs: 55 * M });
    h.frame.resize(300, 160, 1);
    h.layer().clearOps();
    h.flush();
    const xs = pathXs(h);
    // The sparkline runs on to the samples past the tile's edges (clipped), as the line does.
    expect(xs.some((x) => x > 300)).toBe(true);
    expect(xs.some((x) => x < 0)).toBe(true);
  });

  it('stat waits under the pointer', () => {
    const h = start(STAT, flat(100), [300, 160]);
    pointer(h.canvas, 'pointerenter', 150, 80);
    pointer(h.canvas, 'pointermove', 150, 80);
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(200));
    h.flush();
    h.advance(FOLLOW_MS * 2);
    h.flush();
    // The pointer rests on the tile: the number and the sparkline stay as they are.
    expect(shown(h)).toBe('100');
    expect(win(h)).toEqual(W0);
    pointer(h.canvas, 'pointerleave', -10, -10);
    h.flush();
    h.advance(FOLLOW_MS / 2);
    const mid = Number(shown(h));
    expect(mid).toBeGreaterThan(100);
    expect(mid).toBeLessThan(200);
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(shown(h)).toBe('200');
    expect(win(h)).toEqual(WF);
  });

  it('in place eases and crossfades', () => {
    const h = start(LINE_NONE, flat(10), [800, 240]);
    const before = h.a11y.at(-1)?.valueAxis?.max ?? NaN;
    const faded = (): number =>
      marks(h)
        .calls('stroke')
        .filter((o) => o.globalAlpha > 0 && o.globalAlpha < 1).length;
    // The same answer again: nothing fades.
    h.frame.setTimeWindow(W0, 'follow');
    h.frame.setData(flat(10));
    h.flush();
    h.advance(40);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(faded()).toBe(0);
    // A changed answer: the points drawn before fade out under the new ones as the axis eases.
    h.frame.setTimeWindow(W0, 'follow');
    h.frame.setData(flat(100));
    h.flush();
    h.advance(60);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(faded()).toBeGreaterThan(0);
    h.advance(FOLLOW_MS / 2 - 60);
    h.flush();
    const mid = shownNow(h).valueAxis;
    expect(mid?.max).toBeGreaterThan(before);
    expect(mid?.max).toBeLessThan(100);
    expect(mid?.manual).toBe(false);
    expect(win(h)).toEqual(W0);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(h.a11y.at(-1)?.valueAxis?.max).toBeGreaterThanOrEqual(100);
    expect(h.queued()).toBe(0);
  });

  it('area edges', () => {
    // Samples every 15 min: none at the window's ends, one past each.
    const ts = [-30, -15, 0, 15, 30, 45, 60, 75].map((m) => m * M);
    const h = harness(Canvas2DEngine, { clockNow: true });
    h.frame.setSpec(AREA);
    h.frame.setData(seriesData(seriesFrame(K, ts, [1, 2, 3, 4, 5, 6, 7, 8])));
    h.frame.setTimeWindow({ fromMs: 5 * M, toMs: 55 * M });
    h.frame.resize(800, 240, 1);
    h.layer().clearOps();
    h.flush();
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    const ops = h.layer().ops;
    const fill = ops.findIndex((o) => o.op === 'fill' && o.fillStyle === 'gradient-or-pattern');
    expect(fill, 'an area fill').toBeGreaterThanOrEqual(0);
    let begin = fill;
    while (begin > 0 && ops[begin]?.op !== 'beginPath') begin--;
    const xs = ops
      .slice(begin, fill)
      .filter((o) => o.op === 'moveTo' || o.op === 'lineTo')
      .map((o) => (o.args as number[])[0] ?? NaN);
    // The area runs on to the samples past the plot's edges (clipped there), with the line.
    expect(xs.some((x) => x > plot.x + plot.width)).toBe(true);
    expect(xs.some((x) => x < plot.x)).toBe(true);
  });
});
