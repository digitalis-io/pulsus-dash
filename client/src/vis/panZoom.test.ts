/** The arithmetic of a view: `unit:pan-zoom`. */
import { describe, expect, it } from 'vitest';
import { flameFrame, traceFrame } from '../test/panZoomRig';
import {
  fitTo,
  inside,
  pan,
  rangeOf,
  unsoft,
  viewOf,
  wholeOf,
  xOf,
  yOf,
  zoomAt,
  type Frame,
  type View,
} from './panZoom';

const flame = flameFrame();
const trace = traceFrame();

/** The unit under a place of the canvas. */
const under = (x: number, y: number, v: View, f: Frame): [number, number] => [
  (x - xOf(0, v, f)) / v.s,
  (y - yOf(0, v, f)) / v.s,
];

describe('the whole', () => {
  it('fits between the pads by the tighter side, in the middle', () => {
    const v = wholeOf(flame);
    expect(xOf(0, v, flame)).toBeCloseTo(16);
    expect(xOf(1000, v, flame)).toBeCloseTo(1216 - 326);
    expect((yOf(0, v, flame) + yOf(600, v, flame)) / 2).toBeCloseTo((54 + 691 - 58) / 2);
  });

  it('is seen however deep it is, under the least scale too', () => {
    const deep = flameFrame(1216, 200, 20_000);
    const v = wholeOf(deep);
    expect(v.s).toBeLessThan(deep.least);
    expect(yOf(0, v, deep)).toBeCloseTo(54);
    expect(yOf(20_000, v, deep)).toBeCloseTo(200 - 58);
    // From there a wheel outwards doesn't zoom in.
    expect(zoomAt(v, 0.8, 300, 100, deep).s).toBe(v.s);
  });

  it('is the whole range with one axis', () => {
    expect(rangeOf(wholeOf(trace), trace)).toEqual([0, 2840]);
  });
});

describe('zoomAt', () => {
  it('keeps what is under the pointer', () => {
    const v = zoomAt(wholeOf(flame), 3, 420, 210, flame);
    const [x, y] = under(420, 210, wholeOf(flame), flame);
    expect(xOf(x, v, flame)).toBeCloseTo(420);
    expect(yOf(y, v, flame)).toBeCloseTo(210);
  });

  it('stops at the limits without moving the picture', () => {
    const v = zoomAt(wholeOf(flame), 1e9, 420, 210, flame);
    expect(v.s).toBe(400);
    expect(zoomAt(v, 2, 100, 100, flame)).toEqual(v);
    expect(zoomAt(v, 1e-9, 420, 210, flame).s).toBe(0.05);
  });

  it('never shows more than the whole of one axis, nor moves it up or down', () => {
    const near = zoomAt(wholeOf(trace), 4, 200, 10, trace);
    const v = zoomAt(near, 0.3, 1300, 390, trace);
    const [from, to] = rangeOf(v, trace);
    expect(from).toBeGreaterThanOrEqual(-1e-6);
    expect(to).toBeLessThanOrEqual(2840 + 1e-6);
    expect(v.py).toBe(0);
  });
});

describe('fitTo and viewOf', () => {
  it('fits a block by the tighter of its sides', () => {
    const wide = fitTo({ x: 100, y: 50, w: 200, h: 10 }, flame);
    expect([xOf(100, wide, flame), xOf(300, wide, flame)].map(Math.round)).toEqual([16, 890]);
    const tall = fitTo({ x: 100, y: 50, w: 2, h: 100 }, flame);
    expect([yOf(50, tall, flame), yOf(150, tall, flame)].map(Math.round)).toEqual([54, 633]);
  });

  it('cuts a range that begins before the whole, as the mockup does, and moves nothing else', () => {
    const [from, to] = rangeOf(fitTo({ x: -50, y: 0, w: 150, h: 1 }, trace), trace);
    expect(from).toBeCloseTo(0);
    expect(to).toBeCloseTo(100);
  });

  it('goes as near as it can to something without a width', () => {
    const v = fitTo({ x: 700, y: 0, w: 0, h: 1 }, trace);
    expect(v.s).toBeCloseTo(trace.most);
    const [from, to] = rangeOf(v, trace);
    expect((from + to) / 2).toBeCloseTo(700);
    expect(fitTo({ x: 700, y: 9, w: 0, h: 0 }, flame).s).toBe(400);
  });

  it('gives the range back that it was made of', () => {
    const [from, to] = rangeOf(viewOf(123.4, 567.8, trace), trace);
    expect(from).toBeCloseTo(123.4, 9);
    expect(to).toBeCloseTo(567.8, 9);
    const both = rangeOf(viewOf(100, 300, flame), flame);
    expect(both[0]).toBeCloseTo(100, 9);
    expect(both[1]).toBeCloseTo(300, 9);
  });
});

describe('pan', () => {
  it('goes anywhere with a free edge', () => {
    const v = pan(wholeOf(flame), 5000, -3000, flame);
    expect([v.px, v.py]).toEqual([5000 - 155, -3000 - 2]);
  });

  it('stops at the end, and when soft gives less and less', () => {
    const v = viewOf(0, 284, trace);
    expect(pan(v, 100, 0, trace).px).toBeCloseTo(v.px);
    const gave = [100, 400, 1e6].map((d) => pan(v, d, 0, trace, true).px - v.px);
    const e = 0.18 * 1148;
    expect(gave[0]).toBeCloseTo(e * (1 - Math.exp(-100 / (2 * e))), 4);
    expect(gave[1]).toBeGreaterThan(gave[0] ?? 0);
    expect(gave[2]).toBeCloseTo(e, 4);
    expect(inside(pan(v, 400, 0, trace, true), trace).px).toBeCloseTo(v.px);
  });

  it('goes on from a view past the end without a jump', () => {
    const past = pan(viewOf(0, 284, trace), 150, 0, trace, true);
    expect(pan(unsoft(past, trace), 0, 0, trace, true).px).toBeCloseTo(past.px, 6);
  });
});
