/** `prop:pan-zoom`: what holds of the shared zoom after any row of inputs and calls. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rangeOf, viewOf, xOf, yOf, type Frame, type View } from '../vis/panZoom';
import { mulberry32 } from '../test/random';
import { FLAME, flameFrame, panZoomRig, TRACE, traceFrame, type Rig } from '../test/panZoomRig';

const ROUNDS = 1000;
const STEPS = 12;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Rand = (from: number, to: number) => number;

/** The unit that stands under a place of the canvas. */
const under = (x: number, y: number, v: View, f: Frame): [number, number] => [
  (x - xOf(0, v, f)) / v.s,
  (y - yOf(0, v, f)) / v.s,
];

/** Whether the range lies in the whole, to a hundredth of a px. */
function isInside(v: View, f: Frame): boolean {
  const [from, to] = rangeOf(v, f);
  const px = 0.01 / v.s;
  return from >= -px && to <= f.size[0] + px;
}

/** Whether neither end is in sight. */
function isWellInside(v: View, f: Frame): boolean {
  const [from, to] = rangeOf(v, f);
  return from > 0 && to < f.size[0];
}

/** Lets everything end; returns the frames it took. */
function rest(rig: Rig): number {
  let n = 0;
  while (rig.busy() && n < 1000) {
    rig.next(16);
    n++;
  }
  return n;
}

function wheel(rig: Rig, r: Rand): void {
  const f = rig.frame;
  const one = f.axes === 'x';
  const x = r(one ? f.pad[3] : 0, f.w - f.pad[1]);
  const y = r(0, f.h);
  const sideways = r(0, 1) < 0.3;
  const o = sideways
    ? r(0, 1) < 0.5
      ? { shiftKey: true, deltaY: r(-300, 300) }
      : { deltaX: r(100, 300), deltaY: r(-99, 99) }
    : { deltaY: r(-400, 400) };
  const was = rig.control.view();
  const at = under(x, y, was, f);
  rig.send('wheel', x, y, o);
  const v = rig.control.view();
  if (sideways && one) {
    expect(v.s).toBe(was.s);
    return;
  }
  const factor = v.s / was.s;
  const most = Math.exp(0.2 * (Math.abs(o.deltaY) / 100));
  expect(Math.max(factor, 1 / factor)).toBeLessThan(most + 1e-9);
  if (o.deltaY * (v.s - was.s) > 0) expect.fail('it zoomed the wrong way');
  // At an end of the whole the end wins.
  const [from, to] = rangeOf(v, f);
  if (one && (from < 1e-6 * f.size[0] || to > f.size[0] * (1 - 1e-6))) return;
  expect(Math.abs(xOf(at[0], v, f) - x)).toBeLessThan(0.5);
  if (!one) expect(Math.abs(yOf(at[1], v, f) - y)).toBeLessThan(0.5);
}

function drag(rig: Rig, r: Rand): void {
  const f = rig.frame;
  let x = r(200, 800);
  let y = r(50, 150);
  rig.send('pointerdown', x, y);
  const was = rig.control.view();
  const at = under(x, y, was, f);
  for (let i = 0; i < 4; i++) {
    x += r(-150, 150);
    y += r(-60, 60);
    rig.wait(r(2, 30));
    rig.send('pointermove', x, y);
  }
  const v = rig.control.view();
  // Past an end it gives only a part of the way; a move of under 4 px in all is no drag.
  if (
    rig.el.dataset['dragging'] !== undefined &&
    (f.axes === 'both' || (isInside(was, f) && isWellInside(v, f)))
  )
    expect(Math.abs(xOf(at[0], v, f) - x)).toBeLessThan(0.5);
  rig.wait(r(0, 90));
  rig.send('pointerup', x, y);
}

function pinch(rig: Rig, r: Rand): void {
  const f = rig.frame;
  const fingers = [2, 3].map((pointerId) => ({
    pointerId,
    x: r(250, 800),
    y: r(20, 180),
    touch: { pointerId, pointerType: 'touch' },
  }));
  for (const p of fingers) rig.send('pointerdown', p.x, p.y, p.touch);
  const middle = (): [number, number] => {
    const [a, b] = fingers;
    if (a === undefined || b === undefined) throw new Error('two fingers');
    return [(a.x + b.x) / 2, (a.y + b.y) / 2];
  };
  const at = under(...middle(), rig.control.view(), f);
  for (const p of fingers) {
    p.x += r(-80, 80);
    p.y += r(-15, 15);
    rig.send('pointermove', p.x, p.y, p.touch);
  }
  const v = rig.control.view();
  if (f.axes === 'both') {
    const [x, y] = middle();
    expect(Math.abs(xOf(at[0], v, f) - x)).toBeLessThan(0.5);
    expect(Math.abs(yOf(at[1], v, f) - y)).toBeLessThan(0.5);
  }
  for (const p of fingers) rig.send('pointerup', p.x, p.y, p.touch);
}

function resize(rig: Rig, r: Rand): void {
  const f = rig.frame;
  const was = rig.control.view();
  const range = rangeOf(was, f);
  rig.frame =
    f.axes === 'x'
      ? { ...traceFrame(r(500, 1800)) }
      : flameFrame(r(600, 1800), r(200, 900), f.size[1]);
  const now = rangeOf(rig.control.view(), rig.frame);
  if (f.axes === 'x' && isInside(was, f)) {
    expect(now[0]).toBeCloseTo(range[0], 5);
    expect(now[1]).toBeCloseTo(range[1], 5);
  }
}

function call(rig: Rig, r: Rand): void {
  const { control, frame: f } = rig;
  const from = r(0, f.size[0]);
  const v = viewOf(from, from + r(0, f.size[0] / 2), f);
  const which = Math.floor(r(0, 6));
  if (which === 0) control.set(v);
  else if (which === 1) control.fly(v);
  else if (which === 2) control.whole();
  else if (which === 3) control.step(1);
  else if (which === 4) control.step(-1);
  else {
    control.stop();
    expect(rig.busy()).toBe(false);
  }
}

describe('prop:pan-zoom', () => {
  it.each([
    ['both axes, free', flameFrame(), FLAME],
    ['both axes, a whole under the least scale', flameFrame(1216, 200, 3020), FLAME],
    ['one axis, inside the whole, running on', traceFrame(), TRACE],
  ])('%s', (_, frame, feel) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rig = panZoomRig(frame, feel);
    const random = mulberry32(20261231);
    const r: Rand = (from, to) => from + (to - from) * random();
    const doings = [wheel, wheel, drag, drag, pinch, resize, call, call, call];
    for (let round = 0; round < ROUNDS; round++) {
      rig.control.set(viewOf(0, rig.frame.size[0] * r(0.001, 1), rig.frame));
      for (let i = 0; i < STEPS; i++) {
        doings[Math.floor(r(0, doings.length))]?.(rig, r);
        const v = rig.control.view();
        if (rig.frame.axes === 'x') expect(v.py).toBe(0);
        expect(v.s > 0 && Number.isFinite(v.s + v.px + v.py)).toBe(true);
        // Now and then it is left alone, else the next input meets it moving.
        rig.next(r(1, 60), Math.floor(r(0, 8)));
      }
      expect(rest(rig)).toBeLessThan(200);
      if (rig.frame.edge === 'whole') expect(isInside(rig.control.view(), rig.frame)).toBe(true);
      vi.advanceTimersByTime(300);
      expect(rig.told.at(-1)?.moving).toBe(false);
      rig.told.length = 0;
    }
  });
});
