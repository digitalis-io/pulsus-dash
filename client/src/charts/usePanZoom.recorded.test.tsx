/**
 * `unit:mockup-zoom`: the zoom, drag, flights and run-out are those of the two approved mockups.
 * The recordings hold what the mockups' own code did, input by input and frame by frame, under a
 * made-up clock: the flame graph's as three places on the screen (its lower left corner, the middle,
 * its upper right corner), the trace's as the range in sight.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitTo, rangeOf, xOf, yOf, type Frame, type Rect, type View } from '../vis/panZoom';
import { FLAME, panZoomRig, TRACE, type Input } from '../test/panZoomRig';
import recorded from '../test/panZoom.recorded.json';

type At = readonly number[];
type Step =
  | readonly ['start', At]
  | readonly ['wait', number]
  | readonly ['frame', number, At]
  | readonly ['call', 'in' | 'out' | 'whole', At]
  | readonly ['set', View, At]
  | readonly ['fly', Rect, At]
  | readonly ['send', string, number, number, At]
  | readonly ['send', string, number, number, Input, At];

/** How far `v` is from the recorded place, px. */
function off(v: View, f: Frame, at: At): number {
  if (f.axes === 'x') {
    const [from, to] = rangeOf(v, f);
    return Math.max(Math.abs(from - (at[0] ?? NaN)), Math.abs(to - (at[1] ?? NaN))) * v.s;
  }
  const [x, y] = f.size;
  const here = [
    [0, y],
    [x / 2, y / 2],
    [x, 0],
  ].flatMap(([ux = 0, uy = 0]) => [xOf(ux, v, f), yOf(uy, v, f)]);
  return Math.max(...here.map((p, i) => Math.abs(p - (at[i] ?? NaN))));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('unit:mockup-zoom', () => {
  it.each(recorded)('$name', ({ frame, steps }) => {
    const f = frame as unknown as Frame;
    const rig = panZoomRig(f, f.axes === 'x' ? TRACE : FLAME);
    let furthest = { px: 0, step: '' };
    (steps as unknown as Step[]).forEach((step, i) => {
      switch (step[0]) {
        case 'start':
          break;
        case 'wait':
          rig.wait(step[1]);
          return;
        case 'frame':
          rig.next(step[1]);
          break;
        case 'call':
          if (step[1] === 'whole') rig.control.whole();
          else rig.control.step(step[1] === 'in' ? 1 : -1);
          break;
        case 'set':
          // Where the mockup's first notch jumped to from a whole under the least scale.
          rig.control.set(step[1]);
          break;
        case 'fly':
          rig.control.fly(fitTo(step[1], f));
          break;
        case 'send':
          rig.send(step[1], step[2], step[3], step.length === 6 ? step[4] : {});
      }
      const px = off(rig.control.view(), f, step.at(-1) as At);
      if (!(px <= furthest.px)) furthest = { px, step: `${String(i)} ${JSON.stringify(step)}` };
    });
    expect(furthest.px, furthest.step).toBeLessThan(1);
    expect(steps.length).toBeGreaterThan(100);
  });
});
