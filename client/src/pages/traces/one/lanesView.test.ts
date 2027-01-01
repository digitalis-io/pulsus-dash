/** `unit:trace-lanes` (T23-043, T23-044): what the lanes ask for at rest, and where the keys lead. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { broken, wide } from '../../../api/stub/traces/large';
import type { BoxCanvas } from '../../../charts/useBoxCanvas';
import type { PanZoomControl } from '../../../charts/usePanZoom';
import { recordingContext } from '../../../test/recordingContext';
import { readSteps, step, type ReadTrace } from '../../../test/traceKit';
import { sceneOf } from '../../../traces/draw/scene';
import type { Silhouette } from '../../../traces/read/protocol';
import { inside, rangeOf, viewOf, wholeOf, type View } from '../../../vis/panZoom';
import { LanesView, type LanesTold } from './lanesView';

const H = 600;

let large: ReadTrace;
beforeAll(() => {
  large = readSteps(wide(20_000));
});

function lanes(r: ReadTrace, w: number, usual: LanesTold['usual'] = () => null) {
  const view = new LanesView(
    () => undefined,
    () => undefined,
  );
  let now: View | null = null;
  const get = (): View => now ?? wholeOf(view.frame());
  const zoom: PanZoomControl = {
    view: get,
    set: (v) => {
      now = inside(v, view.frame());
    },
    fly: (v) => {
      now = inside(v, view.frame());
      view.moved(now, false);
    },
    stop: () => undefined,
    whole: () => {
      now = null;
      view.moved(get(), false);
    },
    step: () => undefined,
  };
  const box = {
    ref: { current: { clientWidth: w, clientHeight: H } },
    ask: () => undefined,
  } as unknown as BoxCanvas;
  const told = {
    scene: sceneOf(r.cols, r.facts, 'dark'),
    words: [],
    silhouettes: [r.silhouette] as Silhouette[],
    usual,
    selected: -1,
    cursor: null,
    view: null,
    onView: vi.fn(),
    onCounts: vi.fn(),
    onCloser: vi.fn<LanesTold['onCloser']>(),
    opened: false,
    onPress: vi.fn(),
    onHover: vi.fn(),
    onStep: vi.fn<LanesTold['onStep']>(),
    onOpen: vi.fn(),
  };
  const take = (more: Partial<LanesTold> = {}): void => {
    Object.assign(told, more);
    view.take({ ...told }, box, zoom, null);
  };
  take();
  const texts: string[] = [];
  const draw = (): void => {
    const recorded = recordingContext();
    const g = Object.assign(recorded, {
      roundRect: (x: number, y: number, ww: number, hh: number) => {
        recorded.rect(x, y, ww, hh);
      },
      fillText: (text: string) => texts.push(text),
    });
    view.draw(g as unknown as CanvasRenderingContext2D, { w, h: H });
  };
  const sight = (): readonly [number, number] => rangeOf(get(), view.frame());
  return { view, told, zoom, take, draw, sight, texts };
}

describe('a crowded trace at rest', () => {
  it.each([
    [1440, 0.4],
    [2460, 0.4],
    [3840, 0.4],
    [6000, 0.4],
    [3840, 0.95],
    [1440, 0.95],
    [3840, 0],
  ])('%i px wide, from %f on: asks for a closer picture once', (w, at) => {
    const { length } = large.cols;
    const l = lanes(large, w);
    l.zoom.set(viewOf(at * length, (at + 0.05) * length, l.view.frame()));
    for (let k = 0; k < 5; k++) {
      l.draw();
      const last = l.told.onCloser.mock.calls[k];
      if (last === undefined) break;
      const [from, to] = last;
      expect(to - from).toBeLessThan(length / 4);
      l.take({ silhouettes: [large.silhouette, { ...large.silhouette, from, to }] });
    }
    expect(l.told.onCloser).toHaveBeenCalledTimes(1);
  });

  it('asks nothing while all of it is in sight', () => {
    const l = lanes(large, 1440);
    l.draw();
    expect(l.told.onCloser).not.toHaveBeenCalled();
  });
});

describe('keys and the address', () => {
  it('E and the arrows bring what they lead to into sight, as close as before', () => {
    const root = step(null, 'root', 0, 1000);
    const r = readSteps([
      root,
      step(root, 'a', 10, 60),
      step(root, 'bad', 800, 820, { status: 2 }),
    ]);
    const l = lanes(r, 1200);
    const near = (from: number): void => {
      l.zoom.set(viewOf(from * 1e6, (from + 100) * 1e6, l.view.frame()));
    };
    near(0);
    expect(l.view.key('e', false)).toBe(true);
    expect(l.told.onStep).toHaveBeenLastCalledWith(2, 810e6);
    expect(l.sight()[0]).toBeCloseTo(760e6, -3);
    expect(l.sight()[1]).toBeCloseTo(860e6, -3);
    // In sight nothing moves.
    near(790);
    l.view.key('e', false);
    expect(l.sight()[0]).toBeCloseTo(790e6, -3);
    near(0);
    l.take({ cursor: 30e6 });
    l.view.key('ArrowRight', false);
    expect(l.told.onStep).toHaveBeenLastCalledWith(0, 430e6);
    expect(l.sight()[0]).toBeCloseTo(380e6, -3);
  });

  it('after the answer ← goes to the last stretch, → nowhere', () => {
    const r = readSteps(broken());
    const l = lanes(r, 1200);
    l.take({ cursor: 725e6 });
    l.view.key('ArrowRight', false);
    expect(l.told.onStep).not.toHaveBeenCalled();
    l.view.key('ArrowLeft', false);
    expect(l.told.onStep).toHaveBeenLastCalledWith(0, 490e6);
  });

  it('a render before the address has the view doesn’t take it back', () => {
    const l = lanes(large, 1200);
    const { length } = large.cols;
    l.zoom.fly(viewOf(0.2 * length, 0.4 * length, l.view.frame()));
    const [from] = l.sight();
    expect(l.told.onView).toHaveBeenCalledTimes(1);
    l.take({ selected: 3 });
    expect(l.sight()[0]).toBe(from);
    const view = l.told.onView.mock.calls[0]?.[0] as LanesTold['view'];
    l.take({ view });
    expect(l.sight()[0]).toBe(from);
    // Back does.
    l.take({ view: null });
    expect(l.sight()[0]).toBe(0);
  });
});

describe('what is usual', () => {
  it('stands in a box only beside the time of a whole step', () => {
    const work = step(null, 'work', 10, 480);
    const inner = step(work, 'inner', 190, 330);
    const boxes = (steps: Parameters<typeof readSteps>[0]) => {
      const l = lanes(readSteps(steps), 1600, () => 470e6);
      l.draw();
      return l.texts;
    };
    const split = boxes([work, inner]);
    expect(split).toEqual(expect.arrayContaining(['180 ms', '150 ms']));
    expect(split.join(' ')).not.toContain('usually');
    expect(boxes([work])).toContain('470 ms, usually 470 ms');
  });
});
