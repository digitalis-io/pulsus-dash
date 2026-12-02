/**
 * unit:view3d-pan-input (owner request 2026-12-01; T27 §4.3): the 3D input that pans. In the
 * Perspective look a Shift + left drag, a right drag, two touches, a trackpad's two-finger scroll
 * and Shift + an arrow slide the view (the View record's target moves, the angles stay), with the
 * `move` cursor while a drag pans and no browser menu on the canvas; a mouse notch still dollies.
 * In the Waterfall look nothing moves and the frame asks for its "View is fixed" hint.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData } from './api';
import { ControlledFrame } from './controlled';
import type { EngineFrame, StageModel } from './wasm/frame';
import type { ViewWire } from './wasm/protocol';
import { LINE, W0 } from '../test/cameraKit';
import { pointer, wheel } from '../test/engineHarness';

const STAGE: StageModel = {
  plot: { x: 50, y: 8, width: 900, height: 400 },
  valueDomain: { min: 0, max: 100 },
  labelW: 38,
  pickCount: 0,
};

class Inner implements EngineFrame {
  readonly views: ViewWire[] = [];
  readonly selects: [number, number][] = [];
  readonly overlays: unknown[] = [];
  setView3d(v: ViewWire): void {
    this.views.push(v);
  }
  setZone(): void {}
  setSpec(): void {}
  setData(): void {}
  setTheme(): void {}
  setEvents(): void {}
  setSelection(): void {}
  resize(): void {}
  setCamera(): void {}
  setOverlay(o: unknown): void {
    this.overlays.push(o);
  }
  select(x: number, y: number): void {
    this.selects.push([x, y]);
  }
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

const N = 61;
const ts = Array.from({ length: N }, (_, i) => W0.fromMs + ((W0.toMs - W0.fromMs) * i) / (N - 1));
const flat = (key: string, v: number) => ({
  key,
  labels: {},
  timestamps: Float64Array.from(ts),
  values: Float64Array.from(ts, () => v),
});
const DATA: FrameData = {
  kind: 'series',
  series: [flat('000000000000000a', 30), flat('000000000000000b', 70)],
};

function setup(look: 'waterfall' | 'perspective') {
  const frames: (() => void)[] = [];
  let now = 0;
  const canvas = document.createElement('canvas');
  const inner = new Inner();
  const f = new ControlledFrame(canvas, { timeZone: 'UTC', keyTarget: null }, inner, {
    wheelLatch: { lastPageWheel: () => -Infinity },
    defer: (cb) => {
      cb();
    },
    now: () => now,
    requestFrame: (cb) => frames.push(cb),
    cancelFrame: () => undefined,
    viewClock: {
      now: () => now,
      frame: (cb) =>
        frames.push(() => {
          cb(now);
        }),
      cancel: () => undefined,
    },
    reducedMotion: () => true,
  });
  f.setSpec(LINE);
  f.setData(DATA);
  f.setTimeWindow(W0);
  f.resize(1000, 420, 1);
  const run = (): void => {
    for (let k = 0; k < 4; k++) {
      now += 16;
      for (const cb of frames.splice(0)) cb();
    }
  };
  f.setView3dStyle(look);
  f.setView('3d', 'cut');
  run();
  const hints: null[] = [];
  f.on('viewFixedHint', (h) => hints.push(h));
  const pose = (): ViewWire['pose'] => {
    run();
    const v = inner.views.at(-1);
    if (v === undefined) throw new Error('no View record');
    return v.pose;
  };
  return { f, canvas, inner, run, hints, pose };
}

function key(target: EventTarget, k: string, shiftKey: boolean): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

const angles = (p: ViewWire['pose']) => [p.yaw, p.pitch, p.distance];

describe('unit:view3d-pan-input', () => {
  it('Shift + drag pans with the move cursor, keeps the angles and selects nothing', () => {
    const { canvas, inner, pose } = setup('perspective');
    const home = pose();
    pointer(canvas, 'pointerdown', 400, 200, { buttons: 1, shiftKey: true });
    pointer(canvas, 'pointermove', 460, 230, { buttons: 1, shiftKey: true });
    expect(canvas.dataset['gesture']).toBe('pan3d');
    pointer(canvas, 'pointerup', 460, 230, { shiftKey: true });
    expect(canvas.dataset['gesture']).toBeUndefined();
    const p = pose();
    expect(p.target).not.toEqual(home.target);
    expect(angles(p)).toEqual(angles(home));
    expect(inner.selects).toEqual([]);
    // The pointer, at rest where the pan ended, is picked again.
    expect(inner.overlays.at(-1)).toEqual({
      hover: { kind: 'pointer', x: 460, y: 230 },
      box: null,
    });
  });

  it('a plain drag still orbits; a right drag pans; no menu on the canvas', () => {
    const { canvas, pose } = setup('perspective');
    const home = pose();
    pointer(canvas, 'pointerdown', 400, 200, { buttons: 1 });
    pointer(canvas, 'pointermove', 460, 200, { buttons: 1 });
    pointer(canvas, 'pointerup', 460, 200);
    const orbited = pose();
    expect(orbited.yaw).not.toBe(home.yaw);
    pointer(canvas, 'pointerdown', 400, 200, { button: 2, buttons: 2 });
    pointer(canvas, 'pointermove', 360, 240, { button: 2, buttons: 2 });
    pointer(canvas, 'pointerup', 360, 240, { button: 2 });
    const panned = pose();
    expect(panned.target).not.toEqual(orbited.target);
    expect(angles(panned)).toEqual(angles(orbited));
    expect(pointer(canvas, 'contextmenu', 360, 240).defaultPrevented).toBe(true);
  });

  it('two touches pan by their midpoint; the angles stay', () => {
    const { canvas, pose } = setup('perspective');
    const home = pose();
    const touch = { pointerType: 'touch', buttons: 1 };
    pointer(canvas, 'pointerdown', 300, 200, { ...touch, pointerId: 11 });
    pointer(canvas, 'pointerdown', 500, 200, { ...touch, pointerId: 12 });
    pointer(canvas, 'pointermove', 340, 230, { ...touch, pointerId: 11 });
    pointer(canvas, 'pointermove', 540, 230, { ...touch, pointerId: 12 });
    pointer(canvas, 'pointerup', 540, 230, { ...touch, pointerId: 12 });
    pointer(canvas, 'pointerup', 340, 230, { ...touch, pointerId: 11 });
    const p = pose();
    expect(p.target).not.toEqual(home.target);
    expect(angles(p)).toEqual(angles(home));
  });

  it('a trackpad scroll pans; a mouse notch dollies', () => {
    const { canvas, pose } = setup('perspective');
    const home = pose();
    expect(
      wheel(canvas, 400, 200, { deltaX: 12, deltaY: 3.5, altKey: false, timeStamp: 1000 })
        .defaultPrevented,
    ).toBe(true);
    const p = pose();
    expect(p.target).not.toEqual(home.target);
    expect(angles(p)).toEqual(angles(home));
    wheel(canvas, 400, 200, { deltaY: -100, altKey: false, timeStamp: 2000 });
    expect(pose().distance).not.toBe(home.distance);
  });

  it('Shift + an arrow pans; without Shift the arrows stay the crosshair', () => {
    const { canvas, pose } = setup('perspective');
    const home = pose();
    expect(key(canvas, 'ArrowRight', true).defaultPrevented).toBe(true);
    const p = pose();
    expect(p.target).not.toEqual(home.target);
    expect(angles(p)).toEqual(angles(home));
    key(canvas, 'ArrowRight', false);
    expect(pose().target).toEqual(p.target);
  });

  it('the Waterfall look moves nothing and asks for its hint, once a drag', () => {
    const { canvas, hints, pose } = setup('waterfall');
    const home = pose();
    pointer(canvas, 'pointerdown', 400, 200, { buttons: 1, shiftKey: true });
    for (const x of [420, 440, 460]) pointer(canvas, 'pointermove', x, 210, { buttons: 1 });
    pointer(canvas, 'pointerup', 460, 210);
    expect(hints).toHaveLength(1);
    expect(canvas.dataset['gesture']).toBeUndefined();
    key(canvas, 'ArrowLeft', true);
    expect(hints).toHaveLength(2);
    expect(pose()).toEqual(home);
  });
});
