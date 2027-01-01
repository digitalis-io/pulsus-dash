/** `unit:trace-lanes` (T23-043, T23-044): what the lanes ask for at rest, and where the keys lead. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { broken, deep, job, single, wide } from '../../../api/stub/traces/large';
import type { BoxCanvas } from '../../../charts/useBoxCanvas';
import type { PanZoomControl } from '../../../charts/usePanZoom';
import { recordingContext } from '../../../test/recordingContext';
import { readSteps, step, type ReadTrace } from '../../../test/traceKit';
import { shownRows } from '../../../traces/draw/rows';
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
    shown: r.facts.rows === null ? null : shownRows(r.facts.rows, new Set()),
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
    onFold: vi.fn(),
    onRow: vi.fn(),
    onStep: vi.fn<LanesTold['onStep']>(),
    onOpen: vi.fn(),
  };
  const scroll = { scrollTop: 0, style: { setProperty: () => undefined } };
  const take = (more: Partial<LanesTold> = {}): void => {
    Object.assign(told, more);
    view.take({ ...told }, box, zoom, null, scroll as unknown as HTMLElement);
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
  return { view, told, zoom, take, draw, sight, texts, scroll };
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
      const r = readSteps(steps);
      const [m] = r.ask({ t: 'split', asked: { intrinsic: 'name' }, liked: null });
      const l = lanes(m?.t === 'facts' ? { ...r, facts: m.facts } : r, 1600, () => 470e6);
      l.draw();
      return l.texts;
    };
    const split = boxes([work, inner]);
    expect(split).toEqual(expect.arrayContaining(['180 ms', '150 ms']));
    expect(split.join(' ')).not.toContain('usually');
    expect(boxes([work])).toContain('470 ms, usually 470 ms');
  });
});

describe('rows', () => {
  const NAME_X = 120;
  const at = (row: number): number => 30 + row * 24 + 12;

  it('begins at the top; a large one, or one with an open step, where that is in sight', () => {
    const r = readSteps(single());
    const l = lanes(r, 1200);
    l.take({ selected: 2 });
    l.draw();
    expect(l.scroll.scrollTop).toBe(0);
    const low = lanes(r, 1200);
    low.take({ selected: r.cols.n - 1 });
    low.draw();
    expect(low.scroll.scrollTop).toBe(0);
    const asked = lanes(r, 1200);
    asked.take({ selected: r.cols.n - 1, opened: true });
    asked.draw();
    expect(asked.scroll.scrollTop).toBeGreaterThan(150);
    const large = readSteps(deep());
    const chain = lanes(large, 1200);
    chain.take({ selected: 4000 });
    chain.draw();
    expect(chain.scroll.scrollTop).toBeCloseTo(4000 * 24 - 0.5 * (H - 44), -1);
    // Scrolled by hand it stays.
    low.scroll.scrollTop = 40;
    low.draw();
    expect(low.scroll.scrollTop).toBe(40);
    // What a finding leads to comes into sight.
    low.view.show(r.cols.n - 1);
    expect(low.scroll.scrollTop).toBeGreaterThan(150);
  });

  it('a press on a name opens the step, on that of a run the run; in the plot what is there', () => {
    const l = lanes(readSteps(single()), 1200);
    l.draw();
    l.view.press(NAME_X, at(1));
    expect(l.told.onPress).toHaveBeenLastCalledWith(1, null);
    l.view.press(NAME_X, at(9));
    expect(l.told.onFold).toHaveBeenCalledTimes(1);
    expect(l.told.onPress).toHaveBeenCalledTimes(1);
    l.view.press(700, at(0));
    expect(l.told.onPress).toHaveBeenLastCalledWith(0, expect.any(Number));
    l.view.press(1100, at(1));
    expect(l.told.onPress).toHaveBeenLastCalledWith(-1, expect.any(Number));
    // Over the time axis there is no row.
    l.view.press(700, 10);
    expect(l.told.onPress).toHaveBeenLastCalledWith(-1, expect.any(Number));
  });

  it('a drag up or down takes the rows with it, a sideways one doesn’t', () => {
    const l = lanes(readSteps(single()), 1200);
    l.draw();
    l.scroll.scrollTop = 100;
    l.view.grab(600, 300);
    l.view.drag(602, 260);
    expect(l.scroll.scrollTop).toBe(140);
    l.view.letGo();
    l.view.grab(600, 300);
    l.view.drag(640, 305);
    l.view.drag(660, 250);
    expect(l.scroll.scrollTop).toBe(140);
  });

  it('↓ and ↑ go from row to row, past the heading of an open run; Space folds it again', () => {
    const r = readSteps(single());
    const { rows } = r.facts;
    if (rows === null) throw new Error('no rows');
    const l = lanes(r, 1200);
    l.draw();
    l.view.key('ArrowDown', false);
    expect(l.told.onRow).toHaveBeenLastCalledWith(0, -1);
    l.take({ selected: 0 });
    l.view.key('ArrowUp', false);
    expect(l.told.onRow).toHaveBeenCalledTimes(1);
    const [first = 0, second = 0] = rows.of;
    l.take({ selected: first });
    l.view.key(' ', false);
    expect(l.told.onFold).toHaveBeenLastCalledWith(0);
    l.take({ shown: shownRows(rows, new Set([0])) });
    l.view.key('ArrowDown', false);
    expect(l.told.onRow).toHaveBeenLastCalledWith(second, -1);
    l.view.key('ArrowUp', false);
    // Past the heading to what stands over it.
    expect(r.cols.names[r.cols.name[l.told.onRow.mock.lastCall?.[0] as number] ?? 0]).toBe(
      'SELECT basket_lines',
    );
    l.view.key(' ', false);
    expect(l.told.onFold).toHaveBeenLastCalledWith(0);
    l.take({ selected: 0 });
    l.view.key('PageDown', false);
    expect(l.told.onRow.mock.lastCall?.[0]).toBeGreaterThan(10);
  });

  it('Page Up at the heading of an open run on the first row goes to the first below it', () => {
    const many = Array.from({ length: 9 }, (_, k) => step(null, 'begin', k * 10, k * 10 + 5));
    const r = readSteps(many);
    const { rows } = r.facts;
    if (rows === null) throw new Error('no rows');
    const l = lanes(r, 1200);
    l.take({ shown: shownRows(rows, new Set([0])), selected: rows.of[5] ?? 0 });
    l.draw();
    l.view.key('PageUp', false);
    expect(l.told.onRow).toHaveBeenLastCalledWith(rows.of[0], -1);
    l.take({ selected: rows.of[0] ?? 0 });
    l.view.key('ArrowUp', false);
    expect(l.told.onRow).toHaveBeenCalledTimes(1);
  });

  it('a drag up or down is no press', () => {
    const l = lanes(readSteps(single()), 1200);
    l.draw();
    l.view.grab(600, 300);
    expect(l.view.drag(602, 302)).toBe(false);
    expect(l.view.drag(603, 280)).toBe(true);
    expect(l.view.drag(640, 260)).toBe(true);
    l.view.press(640, 260);
    expect(l.told.onPress).not.toHaveBeenCalled();
  });

  it('along the path of a large trace each step comes into sight', () => {
    const r = readSteps(job());
    const l = lanes(r, 1200);
    l.draw();
    const { length } = r.cols;
    l.take({ cursor: length * 0.999 });
    l.view.key('ArrowLeft', false);
    expect(l.told.onStep).toHaveBeenCalledTimes(1);
  });
});

describe('rows that come anew', () => {
  it('the same trace stays where it was scrolled to, and the keys keep the chosen step in sight', () => {
    const r = readSteps(single());
    const { rows } = r.facts;
    if (rows === null) throw new Error('no rows');
    const l = lanes(r, 1200);
    l.draw();
    l.scroll.scrollTop = 77;
    l.take({ scene: sceneOf(r.cols, { ...r.facts, rows: { ...rows } }, 'dark') });
    l.draw();
    expect(l.scroll.scrollTop).toBe(77);
    l.take({ shown: shownRows(rows, new Set([0])), selected: rows.of[17] ?? 0 });
    l.scroll.scrollTop = 400;
    l.view.key(' ', false);
    l.take({ shown: shownRows(rows, new Set()) });
    l.draw();
    expect(l.scroll.scrollTop).toBe(9 * 24);
  });
});
