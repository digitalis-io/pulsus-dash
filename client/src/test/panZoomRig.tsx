/**
 * A picture under `usePanZoom` with a clock of its own: `frame(dt)` runs the browser's frames,
 * `send` the inputs, both as the recordings of `panZoom.recorded.json` name them.
 */
import { render } from '@testing-library/react';
import { useRef } from 'react';
import { vi } from 'vitest';
import { usePanZoom, type PanZoomControl, type PanZoomOptions } from '../charts/usePanZoom';
import type { Frame, View } from '../vis/panZoom';

type Feel = Pick<PanZoomOptions, 'wheelStep' | 'buttonStep' | 'ms' | 'runOut'>;

/** The flame graph's and one trace's, as they were approved. */
export const FLAME: Feel = {
  wheelStep: 1.15,
  buttonStep: 1.5,
  ms: { fit: 360, step: 160 },
  runOut: false,
};
export const TRACE: Feel = {
  wheelStep: Math.exp(0.2),
  buttonStep: 2,
  ms: { fit: 300, step: 300 },
  runOut: true,
};

export const flameFrame = (w = 1216, h = 691, y = 600): Frame => ({
  w,
  h,
  pad: [54, 326, 58, 16],
  size: [1000, y],
  axes: 'both',
  least: 0.05,
  most: 400,
  edge: 'free',
  middle: [(w - 316) / 2, h / 2],
});

export const traceFrame = (w = 1340, length = 2840): Frame => ({
  w,
  h: 400,
  pad: [30, 14, 0, 178],
  size: [length, 1],
  axes: 'x',
  least: (w - 192) / length,
  most: ((w - 192) / length) * 1e5,
  edge: 'whole',
});

export interface Told {
  readonly v: View;
  readonly moving: boolean;
}

export type Input = Partial<
  Record<
    'deltaX' | 'deltaY' | 'deltaMode' | 'pointerId' | 'button' | 'buttons' | 'clientX' | 'clientY',
    number
  >
> & {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly pointerType?: string;
};

export interface Rig {
  readonly control: PanZoomControl;
  readonly el: HTMLElement;
  frame: Frame;
  readonly told: Told[];
  readonly presses: (readonly [number, number])[];
  readonly doubles: (readonly [number, number])[];
  wait(ms: number): void;
  next(dt: number, times?: number): void;
  /** Whether a frame is waited for. */
  busy(): boolean;
  /** Sends an event at canvas px; returns it. */
  send(type: string, x: number, y: number, o?: Input): Event;
  rerender(o?: Partial<PanZoomOptions>): void;
  unmount(): void;
}

/** Where the canvas stands on the page: positions are of the canvas, not of the page. */
const LEFT = 40;
const TOP = 70;

export function panZoomRig(frame: Frame, feel: Feel, more: Partial<PanZoomOptions> = {}): Rig {
  let now = 1000;
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => {
    frames.set(++id, f);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (i: number) => {
    frames.delete(i);
  });
  const told: Told[] = [];
  const presses: [number, number][] = [];
  const doubles: [number, number][] = [];
  const got: { control: PanZoomControl | null; el: HTMLElement | null } = {
    control: null,
    el: null,
  };
  const keep = (c: PanZoomControl): void => {
    got.control = c;
  };
  const state = { frame };

  function Picture({ with: o }: { with: Partial<PanZoomOptions> }) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const control = usePanZoom({
      canvas,
      frame: () => state.frame,
      wheel: 'zoom',
      ...feel,
      onView: (v, moving) => {
        told.push({ v, moving });
      },
      onPress: (x, y) => {
        presses.push([x, y]);
      },
      onDouble: (x, y) => {
        doubles.push([x, y]);
      },
      ...o,
    });
    keep(control);
    return (
      <canvas
        ref={(el) => {
          canvas.current = el;
          if (el === null) return;
          got.el = el;
          el.setPointerCapture = () => undefined;
          el.getBoundingClientRect = () => new DOMRect(LEFT, TOP, state.frame.w, state.frame.h);
        }}
      />
    );
  }

  const page = render(<Picture with={more} />);
  const { control, el } = got;
  if (control === null || el === null) throw new Error('nothing was drawn');
  return {
    control,
    el,
    get frame() {
      return state.frame;
    },
    set frame(f) {
      state.frame = f;
    },
    told,
    presses,
    doubles,
    wait(ms) {
      now += ms;
    },
    next(dt, times = 1) {
      for (let i = 0; i < times; i++) {
        now += dt;
        const due = [...frames.values()];
        frames.clear();
        for (const f of due) f(now);
      }
    },
    busy: () => frames.size > 0,
    send(type, x, y, o = {}) {
      const init = {
        bubbles: true,
        cancelable: true,
        clientX: x + LEFT,
        clientY: y + TOP,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 1,
        pointerType: 'mouse',
        ...o,
      };
      const e =
        type === 'wheel'
          ? new WheelEvent(type, { ...init, buttons: 0 })
          : type === 'dblclick'
            ? new MouseEvent(type, init)
            : new PointerEvent(type, init);
      Object.defineProperty(e, 'timeStamp', { value: now });
      el.dispatchEvent(e);
      return e;
    },
    rerender(o = {}) {
      page.rerender(<Picture with={{ ...more, ...o }} />);
    },
    unmount() {
      page.unmount();
    },
  };
}
