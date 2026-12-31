/** A `ChartEngine` that has only boxes: it records what each frame is told and tells what a test says. */
import type { ChartEngine } from '../engine/api';
import type { BoxEngineFrame, BoxesSpec, BoxEvents, BoxFrame, BoxPose } from '../engine/boxes';

export interface FakeBoxFrame extends BoxEngineFrame {
  readonly canvas: HTMLCanvasElement;
  readonly sent: { readonly spec: BoxesSpec; readonly frame: BoxFrame | null }[];
  readonly views: { readonly t: number; readonly pose: BoxPose }[];
  readonly points: ({ readonly x: number; readonly y: number } | null)[];
  readonly presses: (readonly [number, number])[];
  readonly themes: string[];
  readonly sizes: (readonly [number, number])[];
  disposed: boolean;
  fail(reason: string): void;
  readonly draw: () => void;
  tell<E extends keyof BoxEvents>(e: E, ev: BoxEvents[E]): void;
}

export interface FakeBoxEngine extends ChartEngine {
  readonly frames: FakeBoxFrame[];
  asked: number;
  /** Why there is no engine from now on; null: there is one. */
  off: string | null;
}

export function fakeBoxEngine(off: string | null = null): FakeBoxEngine {
  const frames: FakeBoxFrame[] = [];
  const engine: FakeBoxEngine = {
    frames,
    asked: 0,
    off,
    createFrame: () => {
      throw new Error('no charts here');
    },
    boxes: () => {
      engine.asked += 1;
      if (engine.off !== null) return Promise.resolve(engine.off);
      return Promise.resolve({
        name: 'wasm-webgl2',
        createBoxes: (canvas, _id, onFail) => {
          const drawn = new Set<() => void>();
          const told = {
            places: new Set<(ev: BoxEvents['places']) => void>(),
            box: new Set<(ev: BoxEvents['box']) => void>(),
          };
          const f: FakeBoxFrame = {
            canvas,
            sent: [],
            views: [],
            points: [],
            presses: [],
            themes: [],
            sizes: [],
            disposed: false,
            fail: onFail,
            draw: () => {
              for (const cb of drawn) cb();
            },
            tell: (e, ev) => {
              for (const cb of told[e]) (cb as (x: typeof ev) => void)(ev);
            },
            setBoxes: (spec, frame) => f.sent.push({ spec, frame }),
            setBoxView: (t, pose) => f.views.push({ t, pose }),
            point: (at) => f.points.push(at),
            press: (x, y) => f.presses.push([x, y]),
            setTheme: (t) => f.themes.push(t),
            resize: (w, h) => f.sizes.push([w, h]),
            onBox: (e, cb) => {
              (told[e] as Set<typeof cb>).add(cb);
              return () => (told[e] as Set<typeof cb>).delete(cb);
            },
            onDrawn: (cb) => {
              drawn.add(cb);
              return () => drawn.delete(cb);
            },
            dispose: () => {
              f.disposed = true;
              drawn.clear();
              told.places.clear();
              told.box.clear();
            },
          };
          frames.push(f);
          return f;
        },
      });
    },
  };
  return engine;
}
