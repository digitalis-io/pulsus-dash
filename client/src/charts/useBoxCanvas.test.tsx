/** `unit:box-canvas`: one picture a frame, sharp, and never a frame behind a motion. */
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver, liveObservers, resizeAll } from '../test/fakeResizeObserver';
import { boxText } from '../vis/boxText';
import { onFrame, useBoxCanvas, type BoxCanvas, type Size } from './useBoxCanvas';

let now = 0;
let id = 0;
const frames = new Map<number, FrameRequestCallback>();
const next = (): void => {
  now += 16;
  const due = [...frames.values()];
  frames.clear();
  for (const f of due) f(now);
};

const g = { setTransform: vi.fn(), clearRect: vi.fn() };
let box = { w: 300, h: 200 };

beforeEach(() => {
  frames.clear();
  box = { w: 300, h: 200 };
  installResizeObserver();
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => {
    frames.set(++id, f);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (i: number) => {
    frames.delete(i);
  });
  vi.stubGlobal('devicePixelRatio', 1.5);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(g as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockImplementation(() => box.w);
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockImplementation(() => box.h);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function picture(draw: (g: CanvasRenderingContext2D, size: Size) => void) {
  const got: { canvas: BoxCanvas | null } = { canvas: null };
  const keep = (c: BoxCanvas): void => {
    got.canvas = c;
  };
  function Picture({ draw: d }: { draw: typeof draw }) {
    const canvas = useBoxCanvas(d);
    keep(canvas);
    return <canvas ref={canvas.ref} />;
  }
  const page = render(<Picture draw={draw} />);
  const { canvas } = got;
  const el = page.container.querySelector('canvas');
  if (canvas === null || el === null) throw new Error('nothing was drawn');
  return {
    canvas,
    el,
    again: (d: typeof draw) => {
      page.rerender(<Picture draw={d} />);
    },
    unmount: page.unmount,
    kept: () => got.canvas,
  };
}

describe('unit:box-canvas', () => {
  it('draws once in the next frame however often it is asked, in CSS px on the screen’s dots', () => {
    const draw = vi.fn();
    const { canvas, el } = picture(draw);
    canvas.ask();
    canvas.ask();
    expect(draw).not.toHaveBeenCalled();
    next();
    expect(draw).toHaveBeenCalledExactlyOnceWith(g, { w: 300, h: 200 });
    expect([el.width, el.height]).toEqual([450, 300]);
    expect(g.setTransform).toHaveBeenCalledWith(1.5, 0, 0, 1.5, 0, 0);
    next();
    expect(draw).toHaveBeenCalledOnce();
  });

  it('draws what a step of a motion asks for in the same frame, once', () => {
    const draw = vi.fn();
    const { canvas } = picture(draw);
    next();
    let left = 3;
    const step = (): void => {
      if (--left > 0) onFrame(step);
      canvas.ask();
      canvas.ask();
    };
    onFrame(step);
    draw.mockClear();
    for (let i = 1; i <= 3; i++) {
      next();
      expect(draw).toHaveBeenCalledTimes(i);
    }
    next();
    expect(draw).toHaveBeenCalledTimes(3);
  });

  it('never draws twice in one frame', () => {
    const draw = vi.fn();
    const { canvas } = picture(draw);
    onFrame(canvas.ask);
    next();
    expect(draw).toHaveBeenCalledTimes(1);
    next();
    expect(draw).toHaveBeenCalledTimes(2);
    next();
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('draws another draw, another size and another screen, and nothing without a size', () => {
    const { el, again, kept, canvas } = picture(vi.fn());
    next();
    const draw = vi.fn();
    again(draw);
    expect(kept()).toBe(canvas);
    next();
    box = { w: 400, h: 100 };
    resizeAll(400, 100);
    next();
    expect(draw).toHaveBeenLastCalledWith(g, { w: 400, h: 100 });
    vi.stubGlobal('devicePixelRatio', 2);
    window.dispatchEvent(new Event('resize'));
    next();
    expect([el.width, el.height]).toEqual([800, 200]);
    draw.mockClear();
    box = { w: 0, h: 0 };
    resizeAll(0, 0);
    next();
    expect(draw).not.toHaveBeenCalled();
  });

  it('draws anew on a screen of other dots, without a resize', () => {
    const watched = new Map<string, () => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      addEventListener: (_: string, f: () => void) => watched.set(query, f),
      removeEventListener: () => watched.delete(query),
    }));
    const { el, unmount } = picture(vi.fn());
    next();
    for (const dots of [2, 3]) {
      const [change] = watched.values();
      vi.stubGlobal('devicePixelRatio', dots);
      change?.();
      next();
      expect(el.width).toBe(300 * dots);
      expect([...watched.keys()]).toEqual([`(resolution: ${String(dots)}dppx)`]);
    }
    unmount();
    expect(watched.size).toBe(0);
  });

  it('measures names anew for a new canvas: a font may have come before it', () => {
    let width = 40;
    const pen = { font: '', measureText: () => ({ width }) } as never;
    boxText(pen, 'main', '12px x', 99);
    width = 50;
    picture(vi.fn());
    expect(boxText(pen, 'main', '12px x', 99).width).toBe(50);
    next();
  });

  it('one picture that fails takes no other with it', () => {
    const told = vi.fn();
    vi.stubGlobal('reportError', told);
    picture(() => {
      throw new Error('no');
    });
    const draw = vi.fn();
    picture(draw);
    next();
    expect(told).toHaveBeenCalledOnce();
    expect(draw).toHaveBeenCalledOnce();
  });

  it('ends with the component', () => {
    const draw = vi.fn();
    const { canvas, unmount } = picture(draw);
    unmount();
    canvas.ask();
    next();
    expect(draw).not.toHaveBeenCalled();
    expect(liveObservers()).toBe(0);
  });
});
