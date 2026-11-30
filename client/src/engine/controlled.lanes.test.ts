/**
 * The waterfall's click (owner direction, #69 Part 1; VIZ-085): in 3D a click on a lane (no drag)
 * reports `select` with that series' point, as a click in 2D does, so the series becomes the
 * selection and the engine draws it as the front lane; a drag orbits and selects nothing.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, SelectEvent } from './api';
import { ControlledFrame } from './controlled';
import { boxDepth } from './controller/view';
import { obliquePose, project } from './controller/view3dMath';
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
  setView3d(): void {}
  setZone(): void {}
  setSpec(): void {}
  setData(): void {}
  setTheme(): void {}
  setEvents(): void {}
  setSelection(): void {}
  resize(): void {}
  setCamera(): void {}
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

function setup() {
  const frames: (() => void)[] = [];
  let now = 0;
  const canvas = document.createElement('canvas');
  const f = new ControlledFrame(canvas, { timeZone: 'UTC', keyTarget: null }, new Inner(), {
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
  f.resize(1000, 240, 1);
  const run = (): void => {
    for (let k = 0; k < 4; k++) {
      now += 16;
      for (const cb of frames.splice(0)) cb();
    }
  };
  const selects: SelectEvent[] = [];
  f.on('select', (e) => selects.push(e));
  f.setView('3d', 'cut');
  run();
  return { f, canvas, selects, run };
}

describe('the waterfall click (#69 Part 1)', () => {
  it('a click on the back lane selects its series', () => {
    const { canvas, selects, run } = setup();
    const st = { css: { w: 1000, h: 240 }, plot: STAGE.plot };
    const depth = boxDepth(2);
    const pose = obliquePose(st, depth);
    const a = STAGE.plot.width / STAGE.plot.height;
    const at = project(pose, st, [0.4 * a, 0.7, depth]);
    if (at === null) throw new Error('behind');
    pointer(canvas, 'pointerdown', at.x, at.y, { button: 0, buttons: 1 });
    pointer(canvas, 'pointerup', at.x, at.y, { button: 0 });
    run();
    expect(selects.at(-1)?.item).toMatchObject({
      kind: 'point',
      key: '000000000000000b',
      value: 70,
    });
  });

  it('a drag orbits and selects nothing', () => {
    const { canvas, selects } = setup();
    pointer(canvas, 'pointerdown', 400, 100, { button: 0, buttons: 1 });
    pointer(canvas, 'pointermove', 460, 120, { button: 0, buttons: 1 });
    pointer(canvas, 'pointerup', 460, 120, { button: 0 });
    expect(selects).toEqual([]);
  });
});
