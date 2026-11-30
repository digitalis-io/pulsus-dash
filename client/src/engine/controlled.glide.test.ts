/**
 * A refresh follow's motion on the engine path is cheap per frame on the main thread (ADR-0054):
 * the engine reports a summary for each glide frame it draws, but `ControlledFrame` holds them and
 * reports each frame in `drawn` (its `glide`: the window and value axis the summary says). When the
 * glide ends, the landed summary goes out; a range morph forwards every summary as before.
 */
import { describe, expect, it } from 'vitest';
import type { DrawnEvent, FrameEvents, FrameSummary, TimeWindow } from './api';
import { ControlledFrame } from './controlled';
import { FOLLOW_MS } from './controller/morph';
import type { CameraState, EngineFrame, StageModel } from './wasm/frame';
import { lineData, LINE, W0 } from '../test/cameraKit';

const STAGE: StageModel = {
  plot: { x: 50, y: 8, width: 900, height: 200 },
  valueDomain: { min: 0, max: 30 },
  labelW: 38,
  pickCount: 0,
};

type Cb = (ev: never) => void;

/** An engine frame that "draws" each camera: its summary, then `drawn`, as the worker reports. */
class Inner implements EngineFrame {
  readonly cameras: CameraState[] = [];
  /** The worker reports a summary only when it changed. */
  private last = '';
  private readonly cbs = new Map<string, Set<Cb>>();
  setView3d(): void {
    // The 3D view is the view controller's (#69 Part 1).
  }
  setZone(): void {
    // UTC frames: no zone table (#69 Part 1).
  }
  setSpec(): void {}
  setData(): void {}
  setTheme(): void {}
  setEvents(): void {}
  setSelection(): void {}
  resize(): void {}
  setCamera(c: CameraState): void {
    this.cameras.push(c);
  }
  setOverlay(): void {}
  select(): void {}
  stage(): StageModel | null {
    return STAGE;
  }
  onStage(): () => void {
    return () => undefined;
  }
  on<E extends keyof FrameEvents>(e: E, cb: (ev: FrameEvents[E]) => void): () => void {
    let s = this.cbs.get(e);
    if (s === undefined) {
      s = new Set();
      this.cbs.set(e, s);
    }
    s.add(cb);
    return () => undefined;
  }
  /** The worker presented the last camera. */
  present(): void {
    const c = this.cameras.at(-1);
    if (c === undefined) return;
    const summary: FrameSummary = {
      kind: 'line',
      geo: null,
      seriesTotal: 1,
      seriesShown: 1,
      fromMs: c.view.lo,
      toMs: c.view.hi,
      min: 0,
      max: 30,
      last: 30,
      plot: STAGE.plot,
      valueAxis: {
        min: c.value?.min ?? 0,
        max: c.value?.max ?? 30,
        manual: c.value !== null,
      },
      thresholdLabels: [],
      eventLabels: [],
    };
    const key = JSON.stringify(summary);
    if (key !== this.last) {
      this.last = key;
      for (const cb of this.cbs.get('a11y') ?? []) (cb as (s: FrameSummary) => void)(summary);
    }
    const d: DrawnEvent = { cssWidth: 1000, cssHeight: 240, dpr: 1 };
    for (const cb of this.cbs.get('drawn') ?? []) (cb as (x: DrawnEvent) => void)(d);
  }
  dispose(): void {}
}

function setup(inView = true) {
  let clock = 0;
  const frames: (() => void)[] = [];
  const timers: { due: number; cb: (() => void) | null }[] = [];
  const inner = new Inner();
  const canvas = document.createElement('canvas');
  const f = new ControlledFrame(canvas, { timeZone: 'UTC', keyTarget: null }, inner, {
    wheelLatch: { lastPageWheel: () => -Infinity },
    defer: (cb) => {
      cb();
    },
    now: () => clock,
    setTimer: (cb, ms) => timers.push({ due: clock + ms, cb }),
    clearTimer: (id) => {
      const t = timers[id - 1];
      if (t !== undefined) t.cb = null;
    },
    requestFrame: (cb) => frames.push(cb),
    cancelFrame: () => undefined,
    viewport: (_el, cb) => {
      cb(inView);
      return () => undefined;
    },
  });
  const a11y: FrameSummary[] = [];
  const drawn: DrawnEvent[] = [];
  f.on('a11y', (s) => a11y.push(s));
  f.on('drawn', (d) => drawn.push(d));
  f.setSpec(LINE);
  f.setData(lineData());
  f.setTimeWindow(W0);
  f.resize(1000, 240, 1);
  inner.present();
  /** One animation frame: the camera written, then the worker presents it. */
  const step = (ms: number): void => {
    clock += ms;
    for (const cb of frames.splice(0)) cb();
    // The tasks the frame queued (the landed summary), then the worker's presentation.
    for (const t of timers) {
      if (t.cb === null || t.due > clock) continue;
      const cb = t.cb;
      t.cb = null;
      cb();
    }
    inner.present();
  };
  return { f, inner, step, a11y, drawn };
}

const M = 60_000;
const WF: TimeWindow = { fromMs: W0.fromMs + 5 * M, toMs: W0.toMs + 5 * M };

describe('refresh follow, engine frame, one cheap frame each (ADR-0054)', () => {
  it('a glide holds its summaries', () => {
    const { f, step, a11y, drawn } = setup();
    f.setTimeWindow(WF, 'follow');
    step(16);
    const before = a11y.length;
    const from = drawn.length;
    f.setData(lineData(0, 60, 61, WF.fromMs, WF.toMs));
    for (let t = 0; t <= FOLLOW_MS + 64; t += 16) step(16);
    const glides = drawn.slice(from).flatMap((d) => (d.glide === undefined ? [] : [d.glide]));
    expect(glides.length).toBeGreaterThan(10);
    expect(glides.some((g) => g.fromMs > W0.fromMs && g.fromMs < WF.fromMs)).toBe(true);
    for (let i = 1; i < glides.length; i++) {
      expect(glides[i]?.fromMs ?? NaN).toBeGreaterThanOrEqual(glides[i - 1]?.fromMs ?? NaN);
    }
    // The value range eases as an auto axis.
    expect(glides.every((g) => g.valueAxis?.manual === false)).toBe(true);
    // The landed summary, and no other, reaches the page.
    const after = a11y.slice(before);
    expect(after.length).toBeGreaterThanOrEqual(1);
    expect(after.length).toBeLessThanOrEqual(2);
    expect(after.at(-1)?.fromMs).toBe(WF.fromMs);
    expect(drawn.at(-1)?.glide).toBeUndefined();
  });

  it('off screen a glide writes only the landed camera', () => {
    const { f, inner, step, a11y } = setup(false);
    f.setTimeWindow(WF, 'follow');
    step(16);
    const n = inner.cameras.length;
    const before = a11y.length;
    f.setData(lineData(0, 60, 61, WF.fromMs, WF.toMs));
    for (let t = 0; t <= FOLLOW_MS + 64; t += 16) step(16);
    // The data's own camera write, then nothing until the glide lands.
    const after = inner.cameras.slice(n);
    expect(after.filter((c) => c.view.lo > W0.fromMs && c.view.lo < WF.fromMs)).toHaveLength(0);
    expect(after.at(-1)?.view).toEqual({ lo: WF.fromMs, hi: WF.toMs });
    // The summary held from the data's frame, then the landed one.
    expect(a11y.at(-1)?.fromMs).toBe(WF.fromMs);
    expect(a11y.length - before).toBeLessThanOrEqual(2);
  });

  it('a range morph forwards its summaries', () => {
    const { f, step, a11y, drawn } = setup();
    const before = a11y.length;
    f.setTimeWindow(WF, 'morph');
    for (let t = 0; t <= 600; t += 16) step(16);
    expect(a11y.length - before).toBeGreaterThan(10);
    expect(drawn.every((d) => d.glide === undefined)).toBe(true);
  });
});
