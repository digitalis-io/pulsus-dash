/**
 * The refresh follow on the engine path (`ControlledFrame`): a `follow` window change writes no new
 * camera until the window's data is in; the data goes to the engine frame once, without `reveal`,
 * and then one Camera record per animation frame glides the view over `FOLLOW_MS`. While the
 * pointer rests on the plot the camera holds and the hover is kept. A refresh of a fixed range (a
 * `follow` to the same window) sends its changed data as a crossfade and eases the value range
 * through Camera records; the same answer again is sent as a cut.
 */
import { describe, expect, it, vi } from 'vitest';
import type { TimeWindow } from './api';
import { ControlledFrame } from './controlled';
import { FOLLOW_MS } from './controller/morph';
import type { CameraState, EngineFrame, OverlayState, StageModel } from './wasm/frame';
import { lineData, LINE, W0 } from '../test/cameraKit';
import { pointer } from '../test/engineHarness';

const STAGE: StageModel = {
  plot: { x: 50, y: 8, width: 900, height: 200 },
  valueDomain: { min: 0, max: 30 },
  labelW: 38,
  pickCount: 0,
};

class Inner implements EngineFrame {
  setView3d(): void {
    // The 3D view is the view controller's (#69 Part 1).
  }
  setZone(): void {
    // UTC frames: no zone table (#69 Part 1).
  }
  readonly cameras: CameraState[] = [];
  readonly overlays: OverlayState[] = [];
  readonly data: [unknown, boolean | undefined][] = [];
  setSpec(): void {}
  setData(d: unknown, reveal?: boolean): void {
    this.data.push([d, reveal]);
  }
  setTheme(): void {}
  setEvents(): void {}
  setSelection(): void {}
  resize(): void {}
  setCamera(c: CameraState): void {
    this.cameras.push(c);
  }
  setOverlay(o: OverlayState): void {
    this.overlays.push(o);
  }
  select(): void {}
  stage(): StageModel | null {
    return STAGE;
  }
  onStage(): () => void {
    return () => undefined;
  }
  on(): () => void {
    return () => undefined;
  }
  dispose(): void {}
}

function setup() {
  let clock = 0;
  const frames: (() => void)[] = [];
  const timers: { due: number; cb: () => void }[] = [];
  const inner = new Inner();
  const canvas = document.createElement('canvas');
  const f = new ControlledFrame(canvas, { timeZone: 'UTC', keyTarget: null }, inner, {
    wheelLatch: { lastPageWheel: () => -Infinity },
    defer: (cb) => {
      cb();
    },
    now: () => clock,
    setTimer: (cb, ms) => timers.push({ due: clock + ms, cb }),
    clearTimer: () => undefined,
    requestFrame: (cb) => frames.push(cb),
    cancelFrame: () => undefined,
  });
  f.setSpec(LINE);
  f.setData(lineData());
  f.setTimeWindow(W0);
  f.resize(1000, 240, 1);
  /** Moves the clock and runs one animation frame. */
  const step = (ms: number): void => {
    clock += ms;
    for (const cb of frames.splice(0)) cb();
  };
  return { f, inner, canvas, step };
}

const M = 60_000;
const WF: TimeWindow = { fromMs: W0.fromMs + 5 * M, toMs: W0.toMs + 5 * M };
const view = (inner: Inner) => inner.cameras.at(-1)?.view;

describe('refresh follow, engine frame', () => {
  it('follow camera', () => {
    const { f, inner, step } = setup();
    f.setTimeWindow(WF, 'follow');
    step(16);
    expect(view(inner)).toEqual({ lo: W0.fromMs, hi: W0.toMs });
    f.setData(lineData(0, 30, 61, WF.fromMs, WF.toMs));
    // The data goes once, cut in (no sweep).
    expect(inner.data).toHaveLength(2);
    expect(inner.data.at(-1)?.[1]).toBe(false);
    step(16);
    step(FOLLOW_MS / 2);
    const mid = view(inner);
    expect(mid?.lo).toBeGreaterThan(W0.fromMs);
    expect(mid?.lo).toBeLessThan(WF.fromMs);
    step(FOLLOW_MS / 2);
    expect(view(inner)).toEqual({ lo: WF.fromMs, hi: WF.toMs });
    expect(inner.data).toHaveLength(2);
  });

  it('follow holds under the pointer', () => {
    const { f, inner, canvas, step } = setup();
    pointer(canvas, 'pointermove', 400, 100);
    expect(inner.overlays.at(-1)?.hover).toEqual({ kind: 'pointer', x: 400, y: 100 });
    f.setTimeWindow(WF, 'follow');
    f.setData(lineData(0, 30, 61, WF.fromMs, WF.toMs));
    step(16);
    step(FOLLOW_MS * 2);
    expect(view(inner)).toEqual({ lo: W0.fromMs, hi: W0.toMs });
    // The hover is kept at the pointer.
    expect(inner.overlays.at(-1)?.hover).toEqual({ kind: 'pointer', x: 400, y: 100 });
    pointer(canvas, 'pointerleave', -10, -10);
    step(16);
    step(FOLLOW_MS / 2);
    expect(view(inner)?.lo).toBeGreaterThan(W0.fromMs);
    step(FOLLOW_MS);
    expect(view(inner)).toEqual({ lo: WF.fromMs, hi: WF.toMs });
  });

  it('follow goes on over a pointer that has not moved, and holds once it does', () => {
    const { f, inner, canvas, step } = setup();
    pointer(canvas, 'pointerenter', 400, 100);
    // The browser may tell of it again, where it is.
    const later = vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValue(1e9);
    pointer(canvas, 'pointermove', 400, 100);
    later.mockRestore();
    f.setTimeWindow(WF, 'follow');
    f.setData(lineData(0, 30, 61, WF.fromMs, WF.toMs));
    step(16);
    step(FOLLOW_MS * 2);
    expect(view(inner)).toEqual({ lo: WF.fromMs, hi: WF.toMs });
    expect(inner.overlays.at(-1)?.hover).toEqual({ kind: 'pointer', x: 400, y: 100 });
    pointer(canvas, 'pointermove', 402, 100);
    const next = { fromMs: WF.fromMs + M, toMs: WF.toMs + M };
    f.setTimeWindow(next, 'follow');
    f.setData(lineData(0, 30, 61, next.fromMs, next.toMs));
    step(16);
    step(FOLLOW_MS * 2);
    expect(view(inner)).toEqual({ lo: WF.fromMs, hi: WF.toMs });
  });

  it('follow holds for a pointer that came onto the chart in one step', () => {
    const { f, inner, canvas, step } = setup();
    const at = vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValue(48.6);
    pointer(canvas, 'pointerenter', 400, 100);
    pointer(canvas, 'pointermove', 400, 100);
    at.mockRestore();
    f.setTimeWindow(WF, 'follow');
    f.setData(lineData(0, 30, 61, WF.fromMs, WF.toMs));
    step(16);
    step(FOLLOW_MS * 2);
    expect(view(inner)).toEqual({ lo: W0.fromMs, hi: W0.toMs });
  });

  it('follow in place', () => {
    const { f, inner, step } = setup();
    const transition = (): unknown => {
      const d = inner.data.at(-1)?.[0] as { transition?: string } | undefined;
      return d?.transition;
    };
    // The same answer again: a cut, with no camera change.
    f.setTimeWindow(W0, 'follow');
    f.setData(lineData());
    expect(transition()).toBeUndefined();
    // A changed answer: a crossfade of the changed points, the value range eased by the camera.
    f.setTimeWindow(W0, 'follow');
    f.setData(lineData(0, 60));
    expect(inner.data.at(-1)?.[1]).toBe(false);
    expect(transition()).toBe('crossfade');
    const n = inner.data.length;
    step(16);
    step(FOLLOW_MS / 2);
    const mid = inner.cameras.at(-1);
    expect(mid?.view).toEqual({ lo: W0.fromMs, hi: W0.toMs });
    expect(mid?.value?.max).toBeGreaterThan(30);
    expect(mid?.value?.max).toBeLessThan(60);
    step(FOLLOW_MS);
    expect(inner.cameras.at(-1)?.value).toBeNull();
    // Nothing posted again while it eases.
    expect(inner.data).toHaveLength(n);
  });
});
