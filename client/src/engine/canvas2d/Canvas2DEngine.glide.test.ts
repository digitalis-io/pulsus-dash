/**
 * A refresh follow's motion is cheap per frame (ADR-0054): while a line glides, its value axis
 * eases or a stat counts, the frame draws each animation frame and reports it in `drawn` (with the
 * window and value axis it shows, `glide`), but emits no `a11y` summary: nothing re-renders the
 * page per frame. When the motion ends it reports the landed summary once.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, TimeWindow, VisSpec } from '../api';
import { FOLLOW_MS } from '../controller/morph';
import { Canvas2DEngine } from './Canvas2DEngine';
import {
  harness,
  LINE_NONE,
  pointer,
  seriesData,
  seriesFrame,
  type Harness,
} from '../../test/engineHarness';

const K = '00000000000000a1';
const H = 3_600_000;
const M = 60_000;
const W0: TimeWindow = { fromMs: 0, toMs: H };
const WF: TimeWindow = { fromMs: 10 * M, toMs: H + 10 * M };
const STAT: VisSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' } };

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

function start(spec: VisSpec = LINE_NONE): Harness {
  const h = harness(Canvas2DEngine, { clockNow: true });
  h.frame.setSpec(spec);
  h.frame.setData(flat(10));
  h.frame.setTimeWindow(W0);
  h.frame.resize(800, 240, 1);
  h.flush();
  return h;
}

/** Runs the motion to its end, one 16 ms frame at a time; the drawn events of those frames. */
function run(h: Harness): Harness['drawn'] {
  const from = h.drawn.length;
  for (let t = 0; t <= FOLLOW_MS + 64; t += 16) {
    h.advance(16);
    h.flush();
  }
  return h.drawn.slice(from);
}

describe('refresh follow, one cheap frame each (ADR-0054)', () => {
  it('a glide holds its summary', () => {
    const h = start();
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    const before = h.a11y.length;
    h.frame.setData(flat(40));
    const drawn = run(h);
    const glides = drawn.flatMap((d) => (d.glide === undefined ? [] : [d.glide]));
    // Every frame of the glide is drawn and says what it shows, in order, at the same width.
    expect(glides.length).toBeGreaterThanOrEqual(Math.floor(FOLLOW_MS / 16) - 1);
    for (let i = 1; i < glides.length; i++) {
      expect(glides[i]?.fromMs ?? NaN).toBeGreaterThanOrEqual(glides[i - 1]?.fromMs ?? NaN);
    }
    for (const g of glides) expect(g.toMs - g.fromMs).toBe(H);
    expect(glides.some((g) => g.fromMs > W0.fromMs && g.fromMs < WF.fromMs)).toBe(true);
    // The value axis eases on the way; the summary is not reported per frame.
    const maxes = new Set(glides.map((g) => g.valueAxis?.max));
    expect(maxes.size).toBeGreaterThan(2);
    // One summary, the landed one, after the motion.
    expect(h.a11y.length - before).toBe(1);
    expect(h.a11y.at(-1)?.fromMs).toBe(WF.fromMs);
    expect(h.a11y.at(-1)?.toMs).toBe(WF.toMs);
    expect(h.a11y.at(-1)?.valueAxis?.max).toBeGreaterThanOrEqual(40);
    expect(drawn.at(-1)?.glide).toBeUndefined();
    expect(h.queued()).toBe(0);
  });

  it('a glide frame is one draw, with no blit', () => {
    const h = start();
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    h.frame.setData(flat(40));
    h.advance(16);
    h.flush();
    h.advance(FOLLOW_MS / 2);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    // Drawn straight onto the visible canvas: the layer cache is neither drawn nor blitted.
    expect(h.drawn.at(-1)?.glide).toBeDefined();
    expect(h.visible().calls('drawImage')).toHaveLength(0);
    expect(h.visible().calls('lineTo').length).toBeGreaterThan(0);
    expect(h.layer().ops).toHaveLength(0);
    // The landed frame too: no blit.
    h.advance(FOLLOW_MS);
    h.layer().clearOps();
    h.visible().clearOps();
    h.flush();
    expect(h.drawn.at(-1)?.glide).toBeUndefined();
    expect(h.visible().calls('drawImage')).toHaveLength(0);
    expect(h.visible().calls('lineTo').length).toBeGreaterThan(0);
    // The first frame that draws only the overlay (a hover) draws the cache, then blits it.
    const plot = h.a11y.at(-1)?.plot ?? { x: NaN, y: NaN, width: NaN, height: NaN };
    h.layer().clearOps();
    h.visible().clearOps();
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 2, plot.y + plot.height / 2);
    h.flush();
    expect(h.layer().calls('lineTo').length).toBeGreaterThan(0);
    expect(h.visible().calls('drawImage')).toHaveLength(1);
    // The next hover frame only blits the cache.
    h.layer().clearOps();
    h.visible().clearOps();
    pointer(h.canvas, 'pointermove', plot.x + plot.width / 3, plot.y + plot.height / 2);
    h.flush();
    expect(h.layer().ops).toHaveLength(0);
    expect(h.visible().calls('drawImage')).toHaveLength(1);
  });

  it('a value ease in place holds its summary', () => {
    const h = start();
    h.frame.setTimeWindow(W0, 'follow');
    h.flush();
    const before = h.a11y.length;
    h.frame.setData(flat(100));
    const drawn = run(h);
    const glides = drawn.flatMap((d) => (d.glide === undefined ? [] : [d.glide]));
    expect(glides.length).toBeGreaterThan(5);
    for (const g of glides) expect(g).toMatchObject({ fromMs: W0.fromMs, toMs: W0.toMs });
    expect(h.a11y.length - before).toBe(1);
    expect(h.a11y.at(-1)?.valueAxis?.max).toBeGreaterThanOrEqual(100);
  });

  it('a stat count holds its summary', () => {
    const h = start(STAT);
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    const before = h.a11y.length;
    h.frame.setData(flat(200));
    const drawn = run(h);
    expect(drawn.filter((d) => d.glide !== undefined).length).toBeGreaterThan(5);
    expect(h.a11y.length - before).toBe(1);
    expect(h.a11y.at(-1)?.last).toBe(200);
  });

  it('off screen a glide draws only where it lands', () => {
    const h = start();
    h.inView(false);
    h.frame.setTimeWindow(WF, 'follow');
    h.flush();
    const before = h.a11y.length;
    h.frame.setData(flat(40));
    const drawn = run(h);
    // No motion frame is drawn off screen; the landed one is, with its summary.
    expect(drawn).toHaveLength(1);
    expect(drawn[0]?.glide).toBeUndefined();
    expect(h.a11y.length - before).toBe(1);
    expect(h.a11y.at(-1)?.fromMs).toBe(WF.fromMs);
    expect(h.queued()).toBe(0);
  });

  it('a gesture or a new range reports as before', () => {
    const h = start();
    const before = h.a11y.length;
    h.frame.setTimeWindow(WF, 'morph');
    const drawn = run(h);
    // The range morph is not a follow: its frames report their summary (e2e reads them).
    expect(drawn.every((d) => d.glide === undefined)).toBe(true);
    expect(h.a11y.length - before).toBeGreaterThan(3);
  });
});
