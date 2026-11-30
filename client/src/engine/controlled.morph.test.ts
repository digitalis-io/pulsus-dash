/**
 * The range morph on the engine path (`ControlledFrame`): a `morph` window change writes one Camera
 * record per animation frame at the tweened view (no data is posted again), and the next line data
 * goes to the engine frame with `reveal`; a cut writes the target at once and arms nothing.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, TimeWindow } from './api';
import { ControlledFrame } from './controlled';
import { MORPH_MS } from './controller/morph';
import type { CameraState, EngineFrame, StageModel } from './wasm/frame';
import { lineData, LINE, W0 } from '../test/cameraKit';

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
  readonly data: [FrameData, boolean | undefined][] = [];
  setSpec(): void {}
  setData(d: FrameData, reveal?: boolean): void {
    this.data.push([d, reveal]);
  }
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
  on(): () => void {
    return () => undefined;
  }
  dispose(): void {}
}

function setup() {
  let clock = 0;
  const frames: (() => void)[] = [];
  const inner = new Inner();
  const f = new ControlledFrame(
    document.createElement('canvas'),
    { timeZone: 'UTC', keyTarget: null },
    inner,
    {
      wheelLatch: { lastPageWheel: () => -Infinity },
      defer: (cb) => {
        cb();
      },
      now: () => clock,
      requestFrame: (cb) => frames.push(cb),
      cancelFrame: () => undefined,
    },
  );
  f.setSpec(LINE);
  f.setData(lineData());
  f.setTimeWindow(W0);
  f.resize(1000, 240, 1);
  /** Moves the clock and runs one animation frame. */
  const step = (ms: number): void => {
    clock += ms;
    for (const cb of frames.splice(0)) cb();
  };
  return { f, inner, step, pending: () => frames.length };
}

const H = 3_600_000;
const W1: TimeWindow = { fromMs: W0.fromMs + 2 * H, toMs: W0.toMs + 3 * H };

describe('range morph, engine frame', () => {
  it('camera tween', () => {
    const { f, inner, step, pending } = setup();
    f.setTimeWindow(W1, 'morph');
    expect(inner.cameras.at(-1)?.view).toEqual({ lo: W0.fromMs, hi: W0.toMs });
    // The first animation frame starts the clock.
    step(16);
    step(MORPH_MS / 2);
    const mid = inner.cameras.at(-1)?.view;
    expect(mid?.lo).toBeGreaterThan(W0.fromMs);
    expect(mid?.lo).toBeLessThan(W1.fromMs);
    step(MORPH_MS / 2);
    expect(inner.cameras.at(-1)?.view).toEqual({ lo: W1.fromMs, hi: W1.toMs });
    expect(pending()).toBe(0);
    // The data went once, before the tween: the camera alone moved it.
    expect(inner.data).toHaveLength(1);
  });

  it('reveal flag', () => {
    const { f, inner } = setup();
    f.setTimeWindow(W1, 'morph');
    f.setData(lineData(5, 50));
    expect(inner.data.at(-1)?.[1]).toBe(true);
    // Once: a later refinement only crossfades (its own transition).
    f.setData(lineData(5, 60));
    expect(inner.data.at(-1)?.[1]).toBe(false);
  });

  it('cut', () => {
    const { f, inner, pending } = setup();
    f.setTimeWindow(W1, 'cut');
    expect(inner.cameras.at(-1)?.view).toEqual({ lo: W1.fromMs, hi: W1.toMs });
    expect(pending()).toBe(0);
    f.setData(lineData(5, 50));
    expect(inner.data.at(-1)?.[1]).toBe(false);
  });
});
