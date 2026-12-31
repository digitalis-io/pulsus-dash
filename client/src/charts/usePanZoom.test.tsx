/** `unit:pan-zoom-inputs`: what each input does, and what it leaves to the page. */
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMotionPref } from '../theme/motion';
import { fitTo, rangeOf, viewOf, wholeOf, xOf, yOf, zoomAt, type Frame } from '../vis/panZoom';
import { FLAME, flameFrame, panZoomRig, TRACE, traceFrame, type Rig } from '../test/panZoomRig';

const flame = (): Rig => panZoomRig(flameFrame(), FLAME);
const trace = (): Rig => panZoomRig(traceFrame(), TRACE);
const range = (rig: Rig): readonly [number, number] => rangeOf(rig.control.view(), rig.frame);
const finger = (pointerId: number) => ({ pointerId, pointerType: 'touch' });

/** Drags from the first to the last x, 16 ms a move. */
function drag(rig: Rig, xs: readonly number[]): void {
  xs.forEach((x, i) => {
    if (i > 0) rig.wait(16);
    rig.send(i === 0 ? 'pointerdown' : 'pointermove', x, 100);
  });
}

beforeEach(() => {
  setMotionPref('full');
});
afterEach(() => {
  setMotionPref('system');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the mouse', () => {
  it('begins with the whole and is one control for as long as the canvas lives', () => {
    const rig = flame();
    const { control } = rig;
    expect(control.view()).toEqual(wholeOf(rig.frame));
    control.step(1);
    rig.rerender();
    expect(rig.control).toBe(control);
    expect(rig.busy()).toBe(true);
  });

  it('tells a press and moves nothing by it; under 4 px it is a press', () => {
    const rig = flame();
    const was = rig.control.view();
    drag(rig, [300, 301, 303]);
    rig.send('pointerup', 303, 100);
    expect(rig.presses).toEqual([[303, 100]]);
    expect(rig.control.view()).toBe(was);
    expect(rig.told).toEqual([]);
  });

  it('drags from 4 px on by the whole way, marks it, and tells no press', () => {
    const rig = flame();
    const was = rig.control.view();
    drag(rig, [300, 303, 310]);
    expect(rig.control.view().px).toBeCloseTo(was.px + 10);
    expect(rig.el).toHaveAttribute('data-dragging');
    rig.send('pointerup', 310, 100);
    expect(rig.el).not.toHaveAttribute('data-dragging');
    expect(rig.presses).toEqual([]);
    expect(rig.told.at(-1)?.moving).toBe(false);
    expect(rig.busy()).toBe(false);
  });

  it('exactly 4 px are a drag, on both axes and on one', () => {
    for (const make of [flame, trace]) {
      const rig = make();
      rig.control.step(1);
      rig.next(16, 40);
      const was = rig.control.view();
      rig.send('pointerdown', 300, 100);
      rig.wait(16);
      rig.send('pointermove', 304, 100);
      expect(rig.control.view().px).toBeCloseTo(was.px + 4);
      rig.send('pointerup', 304, 100);
      expect(rig.presses).toEqual([]);
      rig.unmount();
    }
  });

  it('ends when the left button is let go while another is held', () => {
    const rig = flame();
    drag(rig, [300, 340]);
    const was = rig.control.view();
    rig.send('pointermove', 500, 100, { buttons: 2 });
    expect(rig.control.view()).toEqual(was);
  });

  it('a long way straight down is no press on one axis', () => {
    const rig = trace();
    rig.send('pointerdown', 300, 100);
    rig.send('pointermove', 300, 180);
    rig.send('pointermove', 301, 101);
    rig.send('pointerup', 301, 101);
    expect(rig.presses).toEqual([]);
    expect(rig.told).toEqual([]);
  });

  it('leaves the other buttons alone', () => {
    const rig = flame();
    rig.send('pointerdown', 300, 100, { button: 2, buttons: 2 });
    rig.send('pointermove', 400, 100, { buttons: 2 });
    rig.send('pointerup', 400, 100, { button: 2 });
    expect(rig.told).toEqual([]);
    expect(rig.presses).toEqual([]);
  });

  it('ends a drag whose button was let go elsewhere', () => {
    const rig = flame();
    drag(rig, [300, 340]);
    const was = rig.control.view();
    rig.send('pointermove', 500, 100, { buttons: 0 });
    rig.send('pointermove', 600, 100, { buttons: 0 });
    expect(rig.control.view()).toEqual(was);
    expect(rig.told.at(-1)?.moving).toBe(false);
  });

  it('only tells a double-click', () => {
    const rig = flame();
    rig.send('dblclick', 320, 90);
    expect(rig.doubles).toEqual([[320, 90]]);
    expect(rig.busy()).toBe(false);
  });
});

describe('the wheel', () => {
  it('is the page’s without Ctrl or Cmd where it says so', () => {
    const rig = panZoomRig(flameFrame(), FLAME, { wheel: 'ctrl' });
    expect(rig.send('wheel', 300, 100, { deltaY: -100 }).defaultPrevented).toBe(false);
    expect(rig.told).toEqual([]);
    expect(rig.send('wheel', 300, 100, { deltaY: -100, ctrlKey: true }).defaultPrevented).toBe(
      true,
    );
    rig.send('wheel', 300, 100, { deltaY: -100, metaKey: true });
    expect(rig.control.view().s / wholeOf(rig.frame).s).toBeCloseTo(1.15 ** 2);
  });

  it('counts a line as 16 px and a page as the height', () => {
    const rig = flame();
    const s0 = rig.control.view().s;
    rig.send('wheel', 300, 100, { deltaY: -3, deltaMode: 1 });
    const s1 = rig.control.view().s;
    expect(s1 / s0).toBeCloseTo(1.15 ** 0.48);
    rig.send('wheel', 300, 100, { deltaY: -1, deltaMode: 2 });
    expect(rig.control.view().s / s1).toBeCloseTo(1.15 ** 6.91);
  });

  it('zooms about the edge of the plot over the names beside it', () => {
    const rig = trace();
    rig.control.set(viewOf(1000, 2000, rig.frame));
    rig.send('wheel', 20, 100, { deltaY: -100 });
    expect(range(rig)[0]).toBeCloseTo(1000);
    expect(range(rig)[1]).toBeLessThan(1900);
  });

  it('tells that it rests 300 ms after the last one', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rig = flame();
    rig.send('wheel', 300, 100, { deltaY: -100 });
    vi.advanceTimersByTime(200);
    rig.send('wheel', 300, 100, { deltaY: -100 });
    vi.advanceTimersByTime(299);
    expect(rig.told.map((t) => t.moving)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(rig.told.map((t) => t.moving)).toEqual([true, true, false]);
  });

  it('during a drag zooms, and the drag goes on from there', () => {
    const rig = flame();
    drag(rig, [300, 340]);
    rig.send('wheel', 340, 100, { deltaY: -500 });
    const { s, px } = rig.control.view();
    rig.send('pointermove', 350, 100);
    expect(rig.control.view().s).toBe(s);
    expect(rig.control.view().px).toBeCloseTo(px + 10);
  });
});

describe('fingers', () => {
  it('with both axes one is the page’s, and still presses', () => {
    const rig = flame();
    expect(rig.el.style.touchAction).toBe('pan-x pan-y');
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointermove', 360, 100, finger(5));
    rig.send('pointerup', 360, 100, finger(5));
    expect(rig.told).toEqual([]);
    expect(rig.presses).toEqual([]);
    rig.send('pointerdown', 300, 100, finger(6));
    rig.send('pointerup', 300, 100, finger(6));
    expect(rig.presses).toEqual([[300, 100]]);
  });

  it('two move and zoom the picture together, and the page doesn’t scroll', () => {
    const rig = flame();
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointerdown', 400, 100, finger(6));
    const was = rig.control.view();
    rig.send('pointermove', 500, 100, finger(6));
    const about = zoomAt(was, 2, 350, 100, rig.frame);
    expect(rig.control.view().s).toBeCloseTo(2 * was.s);
    expect(rig.control.view().px).toBeCloseTo(about.px + 50);
    const move = new Event('touchmove', { cancelable: true });
    Object.defineProperty(move, 'touches', { value: [1, 2] });
    rig.el.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    rig.send('pointerup', 500, 100, finger(6));
    const end = rig.control.view();
    rig.send('pointermove', 100, 100, finger(5));
    rig.send('pointerup', 100, 100, finger(5));
    expect(rig.control.view()).toBe(end);
    expect(rig.presses).toEqual([]);
    expect(rig.told.at(-1)?.moving).toBe(false);
  });

  it('a third one and its leaving make no jump', () => {
    const rig = flame();
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointerdown', 400, 100, finger(6));
    rig.send('pointerdown', 700, 100, finger(7));
    rig.send('pointerup', 300, 100, finger(5));
    const was = rig.control.view();
    rig.send('pointermove', 701, 100, finger(7));
    expect(rig.control.view().s / was.s).toBeCloseTo(301 / 300);
  });

  it('with one axis one finger moves it sideways', () => {
    const rig = trace();
    rig.control.set(viewOf(1000, 2000, rig.frame));
    expect(rig.el.style.touchAction).toBe('pan-y');
    rig.send('pointerdown', 700, 100, finger(5));
    rig.send('pointermove', 600, 100, finger(5));
    expect(range(rig)[0]).toBeCloseTo(1000 + 100 / rig.control.view().s);
    // The page takes it to scroll.
    rig.send('pointercancel', 600, 100, finger(5));
    expect(rig.told.at(-1)?.moving).toBe(false);
    expect(rig.busy()).toBe(false);
  });

  it('two taps are a double-click, told once', () => {
    const rig = flame();
    for (const x of [300, 306]) {
      rig.send('pointerdown', x, 100, finger(5));
      rig.send('pointerup', x, 100, finger(5));
      rig.wait(120);
    }
    rig.send('dblclick', 306, 100);
    expect(rig.doubles).toEqual([[306, 100]]);
    rig.wait(500);
    rig.send('pointerdown', 306, 100, finger(5));
    rig.send('pointerup', 306, 100, finger(5));
    expect(rig.doubles).toHaveLength(1);
  });
});

describe('flights and the run-out', () => {
  it('any input stops a flight where it is', () => {
    const rig = flame();
    rig.control.step(1);
    rig.next(20, 3);
    const was = rig.control.view();
    expect(was.s).toBeLessThan(1.5 * wholeOf(rig.frame).s);
    rig.send('pointerdown', 300, 100);
    expect(rig.busy()).toBe(false);
    rig.send('pointerup', 300, 100);
    expect(rig.control.view()).toEqual(was);
    expect(rig.told.at(-1)).toEqual({ v: was, moving: false });
    rig.control.whole();
    rig.send('wheel', 300, 100, { deltaY: -100 });
    expect(rig.busy()).toBe(false);
  });

  it('a run-out that is caught past the end stays under the pointer, then goes back', () => {
    const rig = trace();
    rig.control.set(viewOf(0, 1000, rig.frame));
    drag(rig, [300, 320, 345, 370]);
    const past = rig.control.view();
    expect(range(rig)[0]).toBeLessThan(-20);
    rig.send('pointerup', 370, 100);
    rig.next(16);
    const caught = rig.control.view();
    expect(caught.px).not.toBe(past.px);
    rig.send('pointerdown', 700, 100);
    rig.send('pointermove', 704, 100);
    expect(Math.abs(rig.control.view().px - caught.px)).toBeLessThan(4);
    rig.wait(100);
    rig.send('pointerup', 704, 100);
    rig.next(16, 80);
    expect(range(rig)[0]).toBeCloseTo(0);
    expect(rig.busy()).toBe(false);
  });

  it('a press on a run-out past the end lets it go back too', () => {
    const rig = trace();
    rig.control.set(viewOf(0, 1000, rig.frame));
    drag(rig, [300, 500, 800]);
    rig.send('pointerup', 800, 100);
    rig.next(16);
    rig.send('pointerdown', 700, 100);
    rig.send('pointerup', 700, 100);
    rig.next(16, 80);
    expect(range(rig)[0]).toBeCloseTo(0);
  });

  it('stop ends a run-out at once, inside the whole', () => {
    const rig = trace();
    rig.control.set(viewOf(0, 1000, rig.frame));
    drag(rig, [300, 500, 800]);
    rig.send('pointerup', 800, 100);
    rig.next(16);
    rig.control.stop();
    expect(rig.busy()).toBe(false);
    expect(range(rig)[0]).toBeCloseTo(0);
    expect(rig.told.at(-1)?.moving).toBe(false);
  });

  it('nothing moves by itself under reduced motion', () => {
    setMotionPref('reduced');
    const rig = trace();
    rig.control.step(1);
    expect(rig.busy()).toBe(false);
    expect(range(rig)[1] - range(rig)[0]).toBeCloseTo(1420);
    rig.control.set(viewOf(0, 1000, rig.frame));
    drag(rig, [300, 500, 800]);
    rig.send('pointerup', 800, 100);
    expect(rig.busy()).toBe(false);
    expect(range(rig)[0]).toBeCloseTo(0);
  });
});

describe('another size', () => {
  it('keeps the range of one axis, also while it flies there', () => {
    const rig = trace();
    rig.control.fly(viewOf(500, 900, rig.frame));
    rig.next(20, 5);
    rig.frame = traceFrame(700);
    rig.next(20, 20);
    expect(range(rig)[0]).toBeCloseTo(500);
    expect(range(rig)[1]).toBeCloseTo(900);
  });

  it('keeps showing the whole, and else the scale', () => {
    const rig = flame();
    rig.frame = flameFrame(900, 400, 900);
    expect(rig.control.view()).toEqual(wholeOf(rig.frame));
    rig.send('wheel', 300, 100, { deltaY: -300 });
    const { s } = rig.control.view();
    rig.frame = flameFrame(1100, 500, 900);
    expect(rig.control.view().s).toBe(s);
  });

  it('waits while the canvas has no size', () => {
    const rig = flame();
    rig.control.step(1);
    rig.next(20, 10);
    const was = rig.control.view();
    const { frame } = rig;
    rig.frame = { ...frame, w: 0, h: 0 };
    expect(rig.control.view()).toBe(was);
    rig.frame = frame;
    expect(rig.control.view()).toBe(was);
  });
});

describe('two things at once', () => {
  it('a flight begun during a drag ends as it is let go: one loop, and stop ends it', () => {
    const rig = trace();
    rig.control.set(viewOf(1000, 2000, rig.frame));
    drag(rig, [300, 340, 390]);
    rig.control.step(1);
    rig.wait(10);
    rig.send('pointerup', 390, 100);
    rig.next(16);
    rig.control.stop();
    expect(rig.busy()).toBe(false);
    drag(rig, [300, 340, 390]);
    rig.control.step(1);
    rig.send('pointerup', 390, 100);
    act(() => {
      rig.unmount();
    });
    const { length } = rig.told;
    expect(rig.busy()).toBe(false);
    rig.next(16, 5);
    expect(rig.told).toHaveLength(length);
  });

  it('a flight begun during a press goes on, and tells its end once', () => {
    const rig = flame();
    rig.send('pointerdown', 300, 100);
    rig.control.step(1);
    rig.next(16);
    rig.send('pointerup', 300, 100);
    rig.next(16, 20);
    expect(rig.told.filter((t) => !t.moving)).toHaveLength(1);
    expect(rig.control.view().s).toBeCloseTo(1.5 * wholeOf(rig.frame).s);
  });

  it('a flight to a block arrives there in another size as after it', () => {
    const block = { x: 200, y: 400, w: 50, h: 40 };
    const small = flameFrame(1216, 400, 330);
    const at = (during: boolean): [number, number] => {
      const rig = flame();
      rig.control.fly(fitTo(block, rig.frame));
      rig.next(20, during ? 5 : 20);
      rig.frame = small;
      rig.next(20, 20);
      const v = rig.control.view();
      rig.unmount();
      return [xOf(200, v, small), yOf(220, v, small)];
    };
    const [x, y] = at(true);
    const [x2, y2] = at(false);
    expect(x).toBeCloseTo(x2);
    expect(y).toBeCloseTo(y2);
  });

  it('a second finger on a view past the end brings it inside', () => {
    const rig = trace();
    rig.control.set(viewOf(0, 1000, rig.frame));
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointermove', 600, 100, finger(5));
    expect(range(rig)[0]).toBeLessThan(-50);
    rig.send('pointerdown', 700, 100, finger(6));
    rig.send('pointerup', 700, 100, finger(6));
    rig.send('pointerup', 600, 100, finger(5));
    rig.next(16, 80);
    expect(range(rig)[0]).toBeCloseTo(0);
    expect(rig.told.at(-1)?.moving).toBe(false);
  });

  it('a finger that stops a flight and slides away ends the movement', () => {
    const rig = flame();
    rig.control.step(1);
    rig.next(16, 3);
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointermove', 300, 130, finger(5));
    rig.send('pointerup', 300, 130, finger(5));
    expect(rig.told.at(-1)?.moving).toBe(false);
  });

  it('a canvas that goes away during a run-out ends it inside', () => {
    const rig = trace();
    rig.control.set(viewOf(0, 1000, rig.frame));
    drag(rig, [300, 500, 800]);
    rig.send('pointerup', 800, 100);
    rig.next(16);
    rig.rerender({ canvas: { current: null } });
    expect(rig.busy()).toBe(false);
    expect(rig.told.at(-1)?.moving).toBe(false);
    expect(range(rig)[0]).toBeCloseTo(0);
  });
});

describe('a whole under the least scale', () => {
  const deep = (): Rig => panZoomRig(flameFrame(1216, 200, 3020), FLAME);

  it('grows evenly by a pinch and by the wheel', () => {
    const rig = deep();
    const { s } = rig.control.view();
    expect(s).toBeLessThan(0.05);
    rig.send('pointerdown', 300, 100, finger(5));
    rig.send('pointerdown', 400, 100, finger(6));
    rig.send('pointermove', 401, 100, finger(6));
    expect(rig.control.view().s / s).toBeCloseTo(1.01);
    rig.send('pointermove', 399, 100, finger(6));
    expect(rig.control.view().s).toBe(s);
    rig.send('pointerup', 399, 100, finger(6));
    rig.send('pointerup', 300, 100, finger(5));
    rig.control.set(wholeOf(rig.frame));
    rig.send('wheel', 300, 100, { deltaX: 200, deltaY: 0 });
    expect(rig.control.view().s).toBe(s);
    rig.send('wheel', 300, 100, { deltaY: -100 });
    expect(rig.control.view().s / s).toBeCloseTo(1.15);
  });
});

describe('before there is a picture', () => {
  const nothings: [string, Frame][] = [
    ['no content', { ...traceFrame(), size: [0, 1] }],
    ['no canvas', { ...traceFrame(), w: 0, h: 0 }],
  ];
  it.each(nothings)('%s: nothing happens and nothing is told', (_, none) => {
    const doings: ((rig: Rig) => void)[] = [
      (rig) => {
        rig.control.step(1);
      },
      (rig) => {
        rig.control.whole();
      },
      (rig) => {
        rig.control.set({ s: 2, px: 0, py: 0 });
      },
      (rig) => {
        rig.control.fly({ s: 2, px: 0, py: 0 });
      },
      (rig) => {
        rig.control.stop();
      },
      (rig) => {
        expect(rig.send('wheel', 700, 100, { deltaY: -100 }).defaultPrevented).toBe(false);
      },
      (rig) => {
        drag(rig, [300, 400, 500]);
      },
      (rig) => {
        rig.send('pointerdown', 300, 100, finger(5));
        rig.send('pointerdown', 400, 100, finger(6));
        rig.send('pointermove', 450, 100, finger(6));
      },
      (rig) => {
        rig.send('dblclick', 300, 100);
      },
    ];
    for (const doing of doings) {
      const rig = panZoomRig(none, TRACE);
      doing(rig);
      rig.next(16, 3);
      expect(rig.told).toEqual([]);
      // The content comes while it is held.
      rig.frame = traceFrame();
      rig.send('pointermove', 520, 100);
      rig.send('pointerup', 520, 100);
      rig.next(16, 40);
      expect(rig.control.view()).toEqual(wholeOf(rig.frame));
      expect([rig.told, rig.presses, rig.doubles]).toEqual([[], [], []]);
      rig.unmount();
    }
  });
});

it('a range in ns is no whole after another size', () => {
  const hour = 3.6e12;
  const rig = panZoomRig(traceFrame(1340, hour), TRACE);
  rig.control.set(viewOf(hour / 4, (3 * hour) / 4, rig.frame));
  rig.frame = traceFrame(900, hour);
  expect(range(rig)[0] / hour).toBeCloseTo(0.25);
  expect(range(rig)[1] / hour).toBeCloseTo(0.75);
});

it('a view that is no view is not taken', () => {
  const rig = flame();
  const was = rig.control.view();
  rig.control.set({ s: NaN, px: 0, py: 0 });
  rig.control.fly({ s: 0, px: 0, py: 0 });
  rig.next(20, 30);
  expect(rig.control.view()).toBe(was);
});

it('ends with the component', () => {
  const rig = flame();
  rig.control.whole();
  act(() => {
    rig.unmount();
  });
  expect(rig.busy()).toBe(false);
  rig.send('wheel', 300, 100, { deltaY: -100 });
  expect(rig.told).toEqual([]);
});

it('ends with the last frame seen when the canvas goes away and the component stays', () => {
  const rig = trace();
  drag(rig, [600, 660, 720]);
  expect(rig.told.at(-1)?.moving).toBe(true);
  const { frame } = rig;
  // As a page that measures its canvas: without one it throws.
  const gone = (): Frame => {
    throw new Error('there is no canvas');
  };
  rig.rerender({ canvas: { current: null }, frame: gone });
  const last = rig.told.at(-1);
  expect(last?.moving).toBe(false);
  expect(last?.v).toEqual(wholeOf(frame));
  expect(rig.busy()).toBe(false);
});
