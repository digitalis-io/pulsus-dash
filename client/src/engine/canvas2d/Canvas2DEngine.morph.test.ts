/**
 * The range morph on Canvas 2D (`controller/morph.ts`): a `morph` window change tweens the drawn
 * window (and the auto value domain) over `MORPH_MS`, a retarget starts from the window on screen,
 * a cut is instant; the next data sweeps in left of a clip, with a glowing head, over the series
 * drawn before.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, TimeWindow } from '../api';
import { MORPH_MS, REVEAL_MS } from '../controller/morph';
import { Canvas2DEngine } from './Canvas2DEngine';
import {
  harness,
  LINE_NONE,
  seriesData,
  seriesFrame,
  type Harness,
} from '../../test/engineHarness';

const K = '00000000000000a1';
const H = 3_600_000;
const W0: TimeWindow = { fromMs: 0, toMs: H };
const W1: TimeWindow = { fromMs: 2 * H, toMs: 4 * H };
const W2: TimeWindow = { fromMs: -H, toMs: 0 };

/** Samples every minute over [−2 h, 6 h], at `v`. */
const flat = (v: number): FrameData => {
  const ts = Array.from({ length: 481 }, (_, i) => -2 * H + i * 60_000);
  return seriesData(
    seriesFrame(
      K,
      ts,
      ts.map(() => v),
    ),
  );
};

function start(): Harness {
  const h = harness(Canvas2DEngine, { clockNow: true });
  h.frame.setSpec(LINE_NONE);
  h.frame.setData(flat(10));
  h.frame.setTimeWindow(W0);
  h.frame.resize(800, 240, 1);
  h.flush();
  return h;
}

const win = (h: Harness): TimeWindow => {
  const s = h.a11y.at(-1);
  return { fromMs: s?.fromMs ?? NaN, toMs: s?.toMs ?? NaN };
};

describe('range morph, Canvas 2D', () => {
  it('tween 2d', () => {
    const h = start();
    h.frame.setTimeWindow(W1, 'morph');
    h.flush();
    expect(win(h)).toEqual(W0);
    h.advance(MORPH_MS / 2);
    h.flush();
    const mid = win(h);
    expect(mid.fromMs).toBeGreaterThan(W0.fromMs);
    expect(mid.fromMs).toBeLessThan(W1.fromMs);
    expect(mid.toMs - mid.fromMs).toBeGreaterThan(H);
    expect(mid.toMs - mid.fromMs).toBeLessThan(2 * H);
    expect(h.queued()).toBeGreaterThan(0);
    h.advance(MORPH_MS / 2);
    h.flush();
    expect(win(h)).toEqual(W1);
    expect(h.queued()).toBe(0);
  });

  it('a slow first frame', () => {
    const h = start();
    h.frame.setTimeWindow(W1, 'morph');
    // The render that changed the range took 300 ms: the tween starts at its first frame.
    h.advance(300);
    h.flush();
    expect(win(h)).toEqual(W0);
    h.advance(MORPH_MS / 2);
    h.flush();
    expect(win(h).fromMs).toBeGreaterThan(W0.fromMs);
    expect(win(h).fromMs).toBeLessThan(W1.fromMs);
  });

  it('retarget mid-tween', () => {
    const h = start();
    h.frame.setTimeWindow(W1, 'morph');
    h.flush();
    h.advance(MORPH_MS / 2);
    h.flush();
    const mid = win(h);
    h.frame.setTimeWindow(W2, 'morph');
    h.flush();
    // From the window on screen, never back to W0 first.
    expect(win(h)).toEqual(mid);
    h.advance(MORPH_MS / 4);
    h.flush();
    expect(win(h).fromMs).toBeLessThan(mid.fromMs);
    h.advance(MORPH_MS);
    h.flush();
    expect(win(h)).toEqual(W2);
  });

  it('reduced motion cuts', () => {
    const h = start();
    h.frame.setTimeWindow(W1, 'cut');
    h.flush();
    expect(win(h)).toEqual(W1);
    expect(h.queued()).toBe(0);
    // And no reveal: the next data is drawn whole at once.
    h.frame.setData(flat(20));
    h.flush();
    expect(h.queued()).toBe(0);
  });

  it('value tween', () => {
    const h = start();
    const before = h.a11y.at(-1)?.valueAxis?.max ?? NaN;
    h.frame.setData(flat(100));
    h.frame.setTimeWindow(W1, 'morph');
    h.flush();
    h.advance(MORPH_MS / 2);
    h.flush();
    const mid = h.a11y.at(-1)?.valueAxis;
    expect(mid?.max).toBeGreaterThan(before);
    expect(mid?.max).toBeLessThan(100);
    // Drawn as an auto axis: not a pin.
    expect(mid?.manual).toBe(false);
    h.advance(MORPH_MS);
    h.flush();
    expect(h.a11y.at(-1)?.valueAxis?.max).toBeGreaterThanOrEqual(100);
    expect(h.a11y.at(-1)?.valueAxis?.manual).toBe(false);
  });

  it('reveal clip 2d', () => {
    const h = start();
    h.frame.setTimeWindow(W1, 'morph');
    h.flush();
    h.advance(MORPH_MS);
    h.flush();
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, width: NaN };
    // New arrays, the same values: no value tween, so the heads stay inside the plot.
    h.frame.setData(flat(10));
    h.advance(REVEAL_MS / 2);
    h.layer().clearOps();
    h.flush();
    // The sweep's clip: from the canvas's left edge to inside the plot.
    const clips = h
      .layer()
      .calls('rect')
      .map((o) => o.args as number[])
      .filter((a) => a[0] === 0 && a[1] === 0);
    const x = clips.at(-1)?.[2] ?? NaN;
    expect(x).toBeGreaterThan(plot.x);
    expect(x).toBeLessThan(plot.x + plot.width);
    // The glowing head: discs at the sweep.
    const heads = h
      .layer()
      .calls('arc')
      .filter((o) => (o.args as number[])[0] === x);
    expect(heads.length).toBeGreaterThan(0);
    // The previous series is still drawn under the new one.
    h.advance(REVEAL_MS);
    h.flush();
    h.advance(1_000);
    h.flush();
    expect(h.queued()).toBe(0);
  });
});
