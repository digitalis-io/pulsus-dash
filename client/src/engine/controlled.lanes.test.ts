/**
 * The waterfall's click (owner direction, #69 Part 1; VIZ-085): in 3D a click (no drag) is a Select
 * record at the pointer, as in 2D, and the engine picks on the lanes as it presents them (the
 * series shown, their lanes and axis domains; `dash-scene` `pick_item_3d`); a drag orbits and
 * selects nothing. A selection under reduced motion tells the engine to cut the front's move.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, FrameSelection } from './api';
import { ControlledFrame } from './controlled';
import type { EngineFrame, StageModel } from './wasm/frame';
import { LINE, W0 } from '../test/cameraKit';
import { pointer } from '../test/engineHarness';

const STAGE: StageModel = {
  plot: { x: 50, y: 8, width: 900, height: 200 },
  valueDomain: { min: 0, max: 100 },
  labelW: 38,
  pickCount: 0,
};

class Inner implements EngineFrame {
  readonly selects: [number, number][] = [];
  readonly selections: [FrameSelection | null, { cut?: boolean } | undefined][] = [];
  setView3d(): void {}
  setZone(): void {}
  setSpec(): void {}
  setData(): void {}
  setTheme(): void {}
  setEvents(): void {}
  setSelection(s: FrameSelection | null, o?: { cut?: boolean }): void {
    this.selections.push([s, o]);
  }
  resize(): void {}
  setCamera(): void {}
  setOverlay(): void {}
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

function setup(reduced = true) {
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
    reducedMotion: () => reduced,
  });
  f.setSpec(LINE);
  f.setData(DATA);
  f.setTimeWindow(W0);
  f.resize(1000, 240, 1);
  const run = (): void => {
    for (let k = 0; k < 4; k++) {
      now += 16;
      for (const cb of frames.splice(0)) cb();
    }
  };
  f.setView('3d', 'cut');
  run();
  return { f, canvas, inner, run };
}

describe('the waterfall click (#69 Part 1)', () => {
  it('a click in 3D is a Select record at the pointer: the engine picks on what it presents', () => {
    const { canvas, inner } = setup();
    pointer(canvas, 'pointerdown', 412, 96, { button: 0, buttons: 1 });
    pointer(canvas, 'pointerup', 412, 96, { button: 0 });
    expect(inner.selects).toEqual([[412, 96]]);
  });

  it('a drag orbits and selects nothing', () => {
    const { canvas, inner } = setup();
    pointer(canvas, 'pointerdown', 400, 100, { button: 0, buttons: 1 });
    pointer(canvas, 'pointermove', 460, 120, { button: 0, buttons: 1 });
    pointer(canvas, 'pointerup', 460, 120, { button: 0 });
    expect(inner.selects).toEqual([]);
  });

  it('a selection tells the engine to cut the front move under reduced motion only', () => {
    const sel: FrameSelection = { keys: ['000000000000000b'], fromMs: null, toMs: null };
    const reduced = setup(true);
    reduced.f.setSelection(sel);
    expect(reduced.inner.selections.at(-1)?.[1]).toEqual({ cut: true });
    const full = setup(false);
    full.f.setSelection(sel);
    expect(full.inner.selections.at(-1)?.[1]).toEqual({ cut: false });
  });
});
