/**
 * The refresh follow on Canvas 2D (`controller/morph.ts`, `FrameController`): a `follow` window
 * change holds the view on screen until the window's data is in (or `FOLLOW_HOLD_MS` passed), then
 * glides to it over `FOLLOW_MS` with no reveal sweep; the auto value axis eases; the hover stays,
 * and the glide waits while the pointer is on the plot.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, TimeWindow, VisSpec } from '../api';
import { FOLLOW_HOLD_MS, FOLLOW_MS } from '../controller/morph';
import { Canvas2DEngine } from './Canvas2DEngine';
import { seriesColourIndex, themeColours } from './palette';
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

/** Samples every minute over [−2 h, 6 h], at `v`. */
const flat = (v: number): FrameData => {
  const ts = Array.from({ length: 481 }, (_, i) => -2 * H + i * M);
  return seriesData(
    seriesFrame(
      K,
      ts,
      ts.map(() => v),
    ),
  );
};

const BARS: VisSpec = {
  kind: 'bars',
  title: 'T',
  unit: { kind: 'none' },
  stacking: 'normal',
  categoryLabel: 'level',
  categoryOrder: ['info'],
};

function start(spec: VisSpec = LINE_NONE): Harness {
  const h = harness(Canvas2DEngine, { clockNow: true });
  h.frame.setSpec(spec);
  h.frame.setData(flat(10));
  h.frame.setTimeWindow(W0);
  h.frame.resize(800, 240, 1);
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
 * The reveal's sweep clip: a rect from the canvas's top-left corner, in the layer cache or (a
 * follow's motion frame, ADR-0054) on the visible canvas.
 */
const sweepClips = (h: Harness): number =>
  [h.layer(), h.visible()]
    .flatMap((c) => c.calls('rect'))
    .filter((o) => {
      const a = o.args as number[];
      return a[0] === 0 && a[1] === 0;
    }).length;

describe('refresh follow, Canvas 2D', () => {
  it('follow holds, then glides', () => {
    const h = start();
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    h.advance(200);
    h.flush();
    // The old data stays drawn where it was until the new answer is in.
    expect(win(h)).toEqual(W0);
    h.frame.setData(flat(10));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(between(win(h))).toBe(true);
    // The glide frame drew its marks (straight onto the visible canvas).
    expect(h.visible().calls('lineTo').length).toBeGreaterThan(0);
    // No sweep: the new data is drawn whole under the moving scale.
    expect(sweepClips(h)).toBe(0);
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(win(h)).toEqual(WF);
    expect(h.queued()).toBe(0);
  });

  it('follow hold timeout', () => {
    const h = start();
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    h.advance(FOLLOW_HOLD_MS - 100);
    h.flush();
    expect(win(h)).toEqual(W0);
    // No data came: the camera glides anyway.
    h.advance(100);
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(win(h)).toEqual(WF);
  });

  it('follow keeps the hover', () => {
    const h = start();
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    const x = plot.x + plot.width / 2;
    pointer(h.canvas, 'pointermove', x, plot.y + plot.height / 2);
    h.flush();
    const t = h.hover.at(-1)?.tMs;
    expect(t).toBeDefined();
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(10));
    h.flush();
    h.advance(FOLLOW_MS * 2);
    h.flush();
    // The pointer rests on the plot: no glide, the crosshair stays on its time.
    expect(win(h)).toEqual(W0);
    expect(h.hover.at(-1)?.tMs).toBe(t);
    expect(h.hover).not.toContain(null);
    pointer(h.canvas, 'pointerleave', -10, -10);
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(win(h)).toEqual(WF);
  });

  it('a spec that only moves colours keeps the hover, drawn in the new one; another drops it', () => {
    const h = start();
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 2, plot.y + plot.height / 2);
    h.flush();
    expect(h.hover.at(-1)?.rows.map((r) => r.colourIndex)).toEqual([1]);
    const line = { kind: 'line', title: 'T', unit: { kind: 'none' } } as const;
    const recoloured: VisSpec = { ...line, seriesStyle: { [K]: { colour: 4 } } };
    // With the data of a refresh, as a chart sends it.
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setSpec(recoloured);
    h.frame.setData(flat(10));
    h.flush();
    expect(h.hover).not.toContain(null);
    expect(h.hover.at(-1)?.rows.map((r) => r.colourIndex)).toEqual([4]);
    // The glide still waits for the pointer, and runs once it is gone.
    pointer(h.canvas, 'pointerleave', -10, -10);
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 2, plot.y + plot.height / 2);
    h.flush();
    h.frame.setSpec({ ...recoloured, title: 'Other' });
    expect(h.hover.at(-1)).toBeNull();
  });

  it('follow eases the value axis', () => {
    const h = start();
    const before = h.a11y.at(-1)?.valueAxis?.max ?? NaN;
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(100));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    const mid = shownNow(h).valueAxis;
    expect(mid?.max).toBeGreaterThan(before);
    expect(mid?.max).toBeLessThan(100);
    expect(mid?.manual).toBe(false);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(h.a11y.at(-1)?.valueAxis?.max).toBeGreaterThanOrEqual(100);
    expect(h.a11y.at(-1)?.valueAxis?.manual).toBe(false);
  });

  it('follow glides bars', () => {
    const h = start(BARS);
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(flat(10));
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.flush();
    expect(between(win(h))).toBe(true);
    h.advance(FOLLOW_MS);
    h.flush();
    expect(win(h)).toEqual(WF);
  });

  it('follow edge segment', () => {
    // Samples every 15 min: none at the window's end, the next one past it.
    const ts = [-30, -15, 0, 15, 30, 45, 60, 75].map((m) => m * M);
    const h = harness(Canvas2DEngine, { clockNow: true });
    h.frame.setSpec(LINE_NONE);
    h.frame.setData(seriesData(seriesFrame(K, ts, [1, 2, 3, 4, 5, 6, 7, 8])));
    h.frame.setTimeWindow({ fromMs: 5 * M, toMs: 55 * M });
    h.frame.resize(800, 240, 1);
    h.layer().clearOps();
    h.flush();
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    const xs = ['moveTo', 'lineTo'].flatMap((op) =>
      h
        .layer()
        .calls(op)
        .map((o) => (o.args as number[])[0] ?? NaN),
    );
    // The line runs on to the samples outside the plot (clipped there), so a point gliding in
    // from the right enters along its segment instead of popping in.
    expect(xs.some((x) => x > plot.x + plot.width)).toBe(true);
    expect(xs.some((x) => x < plot.x)).toBe(true);
  });
});

// sameKeys crossfade (#543, T27-015, ADR-0039): a refresh whose ranked set changed fades the set
// drawn before out under the new one; a kept series keeps its colour; the same keys glide alone.
describe('sameKeys crossfade, Canvas 2D', () => {
  const KA = '00000000000000aa';
  const KB = '00000000000000bb';
  const KC = '00000000000000cc';
  const C = themeColours('dark');
  const colourOf = (key: string): string => C.series[seriesColourIndex({ key, labels: {} })] ?? '';
  const ts = Array.from({ length: 481 }, (_, i) => -2 * H + i * M);
  const set = (...keys: string[]): FrameData =>
    seriesData(
      ...keys.map((k, i) =>
        seriesFrame(
          k,
          ts,
          ts.map(() => 10 + 10 * i),
        ),
      ),
    );
  const marks = (h: Harness) => (h.layer().ops.length > 0 ? h.layer() : h.visible());
  const faded = (h: Harness): number =>
    marks(h)
      .calls('stroke')
      .filter((o) => o.globalAlpha > 0 && o.globalAlpha < 1).length;
  const strokedIn = (h: Harness, key: string): boolean =>
    marks(h)
      .calls('stroke')
      .some((o) => o.strokeStyle === colourOf(key) && o.globalAlpha === 1);

  function begin(data: FrameData): Harness {
    const h = harness(Canvas2DEngine, { clockNow: true });
    h.frame.setSpec(LINE_NONE);
    h.frame.setData(data);
    h.frame.setTimeWindow(W0);
    h.frame.resize(800, 240, 1);
    h.flush();
    return h;
  }

  it('a changed set crossfades; a kept series keeps its colour', () => {
    const h = begin(set(KA, KB));
    h.layer().clearOps();
    h.visible().clearOps();
    h.frame.setTimeWindow(W0);
    h.flush();
    expect(strokedIn(h, KA)).toBe(true);
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(set(KA, KC));
    h.flush();
    h.advance(60);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(faded(h)).toBeGreaterThan(0);
    expect(strokedIn(h, KA)).toBe(true);
  });

  it('the same keys do not fade', () => {
    const h = begin(set(KA, KB));
    h.frame.setTimeWindow(WF, 'follow');
    h.frame.setData(set(KB, KA));
    h.flush();
    h.advance(60);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(faded(h)).toBe(0);
  });
});
