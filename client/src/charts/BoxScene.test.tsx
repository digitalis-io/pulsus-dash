/**
 * `BoxScene` (ADR-0100): the engine is asked for by the first turn and not before; the caller's
 * picture goes only when the engine's is there and comes back before it goes; the hand, the keys,
 * the names; a motion that isn't wanted; no engine, one that begins again and one that fails.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapScene } from '../dev/boxScenes';
import { ChartEngineContext } from '../engine/index';
import { fakeBoxEngine, type FakeBoxEngine, type FakeBoxFrame } from '../test/fakeBoxEngine';
import { installIntersectionObserver, setVisible } from '../test/fakeIntersectionObserver';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { setMotionPref } from '../theme/motion';
import { BoxScene, type BoxSceneProps } from './BoxScene';

const map = mapScene('dark');
let steps: FrameRequestCallback[] = [];
let clock = 0;

/** Runs animation frames 16 ms apart for `ms`. */
function pass(ms: number): void {
  act(() => {
    for (const end = clock + ms; clock < end;) {
      clock += 16;
      for (const s of steps.splice(0)) s(clock);
    }
  });
}

beforeEach(() => {
  steps = [];
  clock = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => steps.push(cb));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    steps[id - 1] = () => undefined;
  });
  installResizeObserver();
  installIntersectionObserver();
  setMotionPref('full');
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(50);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(16);
  HTMLElement.prototype.setPointerCapture = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Page(p: Partial<BoxSceneProps>) {
  const [pose, setPose] = useState<'plan' | 'stand'>(p.spec?.pose ?? 'plan');
  return (
    <BoxScene
      frame={map.frame}
      flat={<p>the flat picture</p>}
      {...p}
      onPose={(to) => {
        p.onPose?.(to);
        setPose(to);
      }}
      spec={{ ...(p.spec ?? map.spec), pose }}
    />
  );
}

const show = (engine: FakeBoxEngine, p: Partial<BoxSceneProps> = {}) =>
  render(
    <ChartEngineContext.Provider value={engine}>
      <Page {...p} />
    </ChartEngineContext.Provider>,
  );
const scene = (): HTMLElement => screen.getByRole('group', { name: 'Who calls whom' });
const state = (): string | null => scene().getAttribute('data-box-scene');
const stage = (): HTMLElement => {
  const s = scene().querySelector('canvas')?.parentElement;
  if (s === null || s === undefined) throw new Error('no canvas');
  return s;
};
const flat = (): HTMLElement => {
  const f = screen.getByText('the flat picture').parentElement;
  if (f === null) throw new Error('no flat picture');
  return f;
};
const press3d = () =>
  act(async () => {
    fireEvent.click(screen.getByRole('radio', { name: '3D' }));
    await Promise.resolve();
  });

const loaded = () => act(() => Promise.resolve());

/** Stood up and at rest. */
async function standing(engine = fakeBoxEngine(), p: Partial<BoxSceneProps> = {}) {
  const page = show(engine, p);
  await press3d();
  const f = engine.frames[0];
  if (f === undefined) throw new Error('no frame');
  act(f.draw);
  pass(600);
  act(f.draw);
  return { f, engine, page };
}
const lastView = (f: FakeBoxFrame) => f.views.at(-1);
const again = (page: ReturnType<typeof show>, engine: FakeBoxEngine, p: Partial<BoxSceneProps>) => {
  page.rerender(
    <ChartEngineContext.Provider value={engine}>
      <Page {...p} />
    </ChartEngineContext.Provider>,
  );
};
/** Turned back and lying flat. */
function back(f: FakeBoxFrame): void {
  fireEvent.keyDown(scene(), { key: 't' });
  pass(600);
  act(f.draw);
  expect(state()).toBe('flat');
}

describe('turning', () => {
  it('asks for the engine with the first turn only', async () => {
    const engine = fakeBoxEngine();
    show(engine);
    expect(engine.asked).toBe(0);
    expect(scene().querySelector('canvas')).toBeNull();
    await press3d();
    expect(engine.asked).toBe(1);
    expect(engine.frames).toHaveLength(1);
  });

  it('starts in the plan, keeps the flat picture until the first draw, stands up in 480 ms', async () => {
    const engine = fakeBoxEngine();
    show(engine);
    await press3d();
    const f = engine.frames[0];
    if (f === undefined) throw new Error('no frame');
    expect(f.views.map((v) => v.t)).toEqual([0]);
    expect(f.sizes).toEqual([[800, 400]]);
    pass(200);
    expect(state()).toBe('waiting');
    expect(flat()).not.toHaveAttribute('data-behind');
    act(f.draw);
    expect(state()).toBe('shown');
    expect(flat()).toHaveAttribute('data-behind');
    pass(240);
    expect(lastView(f)?.t).toBeGreaterThan(0.2);
    expect(lastView(f)?.t).toBeLessThan(0.95);
    pass(272);
    expect(lastView(f)).toEqual({
      t: 1,
      pose: { yaw: -0.5, pitch: 0.36, distance: 1, target: [0, 0, 0] },
    });
    // At rest nothing is sent.
    const n = f.views.length;
    pass(500);
    expect(f.views).toHaveLength(n);
    const ts = f.views.map((v) => v.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
  });

  it('T turns back; the flat picture comes once the plan is drawn', async () => {
    const { f } = await standing();
    fireEvent.keyDown(scene(), { key: 't' });
    pass(600);
    expect(lastView(f)?.t).toBe(0);
    expect(state()).toBe('shown');
    act(f.draw);
    expect(state()).toBe('flat');
    expect(flat()).not.toHaveAttribute('data-behind');
    expect(f.disposed).toBe(false);
    // And up again, with the engine that is there.
    await press3d();
    act(f.draw);
    pass(600);
    expect(lastView(f)?.t).toBe(1);
  });

  it('back in 2D no later picture of the engine comes over the page’s own', async () => {
    const { f, engine, page } = await standing();
    expect(f.canvas.style.visibility).toBe('');
    back(f);
    const hidden = (): void => {
      act(f.draw);
      expect(f.canvas.style.visibility).toBe('hidden');
      expect(state()).toBe('flat');
    };
    // The one that the held dashes ask for, then new content and another size.
    hidden();
    again(page, engine, { frame: { ...map.frame } });
    hidden();
    vi.stubGlobal('devicePixelRatio', 2);
    fireEvent(window, new Event('resize'));
    hidden();
  });

  it('T twice while the engine loads leaves the 2D picture', async () => {
    const engine = fakeBoxEngine();
    show(engine);
    fireEvent.keyDown(scene(), { key: 't' });
    fireEvent.keyDown(scene(), { key: 't' });
    await loaded();
    expect(engine.frames).toHaveLength(0);
    expect(state()).toBe('flat');
    // Three times: one scene, not two.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(scene(), { key: 't' });
    await loaded();
    expect(engine.frames).toHaveLength(1);
    expect(state()).toBe('waiting');
  });

  it('some time after the turn back the engine’s picture goes, and the next turn makes another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { f, engine } = await standing();
      vi.advanceTimersByTime(60_000);
      expect(f.disposed).toBe(false);
      back(f);
      vi.advanceTimersByTime(5_000);
      expect(f.disposed).toBe(false);
      // A turn in time keeps it.
      await press3d();
      act(f.draw);
      pass(600);
      vi.advanceTimersByTime(60_000);
      expect(f.disposed).toBe(false);
      back(f);
      vi.advanceTimersByTime(30_000);
      expect(f.disposed).toBe(true);
      expect(f.canvas.isConnected).toBe(false);
      await press3d();
      const g = engine.frames[1];
      if (g === undefined) throw new Error('no second frame');
      expect(g.sent[0]?.frame).toBe(map.frame);
      act(g.draw);
      pass(600);
      expect(lastView(g)?.t).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the focus along when it covers what had it', async () => {
    const engine = fakeBoxEngine();
    show(engine, { flat: <button>a node</button> });
    const node = screen.getByRole('button', { name: 'a node' });
    node.focus();
    await act(async () => {
      fireEvent.keyDown(node, { key: 't' });
      await Promise.resolve();
    });
    expect(node).toHaveFocus();
    act(() => engine.frames[0]?.draw());
    expect(state()).toBe('shown');
    expect(scene()).toHaveFocus();
  });

  it('turns round half way', async () => {
    const { f } = await standing();
    fireEvent.keyDown(scene(), { key: 'T' });
    pass(240);
    const half = lastView(f)?.t ?? 0;
    expect(half).toBeGreaterThan(0);
    fireEvent.keyDown(scene(), { key: 't' });
    pass(32);
    expect(Math.abs((lastView(f)?.t ?? 0) - half)).toBeLessThan(0.15);
    pass(500);
    expect(lastView(f)?.t).toBe(1);
  });

  it('is a cut without motion, and no dashes run', async () => {
    setMotionPref('reduced');
    const engine = fakeBoxEngine();
    show(engine);
    await press3d();
    const f = engine.frames[0];
    if (f === undefined) throw new Error('no frame');
    act(f.draw);
    expect(f.views.map((v) => v.t)).toEqual([0, 1]);
    expect(f.sent.at(-1)?.spec.moving).toBe(false);
  });
});

describe('where it stands up', () => {
  it('without motion too it is where the page has it now, not where it stood last', async () => {
    setMotionPref('reduced');
    const { f, engine, page } = await standing();
    expect(lastView(f)?.pose.yaw).toBe(-0.5);
    back(f);
    const spec = { ...map.spec, home: { yaw: 1, pitch: 0.4 } };
    again(page, engine, { spec });
    await press3d();
    act(f.draw);
    act(f.draw);
    expect(lastView(f)).toMatchObject({ t: 1, pose: { yaw: 1, pitch: 0.4 } });
  });

  it('turned back while the engine begins again, the next turn starts from the 2D picture', async () => {
    const { f, engine } = await standing();
    act(() => {
      f.fail('restart');
    });
    await loaded();
    const [, second] = engine.frames;
    if (second === undefined) throw new Error('no second frame');
    // Its picture isn't there yet.
    fireEvent.keyDown(scene(), { key: 't' });
    expect(state()).toBe('flat');
    await press3d();
    expect(lastView(engine.frames.at(-1) ?? second)?.t).toBe(0);
  });

  it('the switch is where the page has room for it, and not before it is there', async () => {
    const place = document.createElement('div');
    document.body.append(place);
    const engine = fakeBoxEngine();
    const page = show(engine, { switchIn: null });
    expect(screen.queryByRole('radio', { name: '3D' })).toBeNull();
    again(page, engine, { switchIn: place });
    expect(place.contains(screen.getByRole('radio', { name: '3D' }))).toBe(true);
    await press3d();
    expect(engine.frames).toHaveLength(1);
    place.remove();
  });
});

describe('what the engine is told', () => {
  it('the content once, the spec when it changes', async () => {
    const engine = fakeBoxEngine();
    const { page, f } = await standing(engine);
    expect(f.sent.filter((s) => s.frame !== null)).toHaveLength(1);
    const n = f.sent.length;
    page.rerender(
      <ChartEngineContext.Provider value={engine}>
        <Page spec={{ ...map.spec, focus: [1, 2] }} />
      </ChartEngineContext.Provider>,
    );
    expect(f.sent).toHaveLength(n + 1);
    expect(f.sent.at(-1)).toMatchObject({ frame: null, spec: { focus: [1, 2] } });
  });

  it('dashes stop out of sight', async () => {
    const { f } = await standing();
    expect(f.sent.at(-1)?.spec.moving).toBe(true);
    setVisible(scene(), false);
    expect(f.sent.at(-1)?.spec.moving).toBe(false);
    setVisible(scene(), true);
    expect(f.sent.at(-1)?.spec.moving).toBe(true);
  });

  it('dashes stop behind the flat picture, and run with the next turn', async () => {
    const { f } = await standing();
    fireEvent.keyDown(scene(), { key: 't' });
    pass(600);
    act(f.draw);
    expect(state()).toBe('flat');
    expect(f.sent.at(-1)?.spec.moving).toBe(false);
    await press3d();
    expect(f.sent.at(-1)?.spec.moving).toBe(true);
    expect(f.sent.filter((s) => s.frame !== null)).toHaveLength(1);
  });

  it('another zoom of the page is another size', async () => {
    const { f } = await standing();
    const n = f.sizes.length;
    fireEvent(window, new Event('resize'));
    expect(f.sizes).toHaveLength(n);
    vi.stubGlobal('devicePixelRatio', 2);
    fireEvent(window, new Event('resize'));
    expect(f.sizes).toHaveLength(n + 1);
  });

  it('leaves nothing behind', async () => {
    const { page, f } = await standing();
    page.unmount();
    expect(f.disposed).toBe(true);
    pass(100);
  });
});

describe('the hand', () => {
  const at = (x: number, y: number, o = {}) => ({ clientX: x, clientY: y, pointerId: 1, ...o });

  it('a drag turns, with Shift it moves, and neither presses', async () => {
    const { f } = await standing();
    const home = lastView(f)?.pose;
    fireEvent.pointerDown(stage(), at(100, 100));
    fireEvent.pointerMove(stage(), at(140, 120));
    expect(lastView(f)?.pose.yaw).toBeCloseTo((home?.yaw ?? 0) - 0.2);
    expect(lastView(f)?.pose.pitch).toBeCloseTo((home?.pitch ?? 0) + 0.1);
    fireEvent.pointerMove(stage(), at(150, 120, { shiftKey: true }));
    expect(lastView(f)?.pose.target).not.toEqual([0, 0, 0]);
    fireEvent.pointerUp(stage(), at(150, 120));
    expect(f.presses).toEqual([]);
    fireEvent.doubleClick(stage());
    pass(400);
    expect(lastView(f)?.pose).toEqual(home);
  });

  it('a press that trembles is a press, however many moves it makes', async () => {
    const { f } = await standing();
    const n = f.views.length;
    fireEvent.pointerDown(stage(), at(100, 100));
    for (const [x, y] of [
      [101, 100],
      [101, 102],
      [100, 102],
      [102, 101],
      [100, 100],
    ] as const)
      fireEvent.pointerMove(stage(), at(x, y));
    expect(f.views).toHaveLength(n);
    fireEvent.pointerUp(stage(), at(100, 100));
    expect(f.presses).toEqual([[100, 100]]);
  });

  it('a slow drag turns by the whole way, and back at its start it is still no press', async () => {
    const { f } = await standing();
    const yaw = lastView(f)?.pose.yaw ?? 0;
    fireEvent.pointerDown(stage(), at(100, 100));
    for (let x = 101; x <= 110; x++) fireEvent.pointerMove(stage(), at(x, 100));
    expect(lastView(f)?.pose.yaw).toBeCloseTo(yaw - 0.05);
    for (let x = 109; x >= 100; x--) fireEvent.pointerMove(stage(), at(x, 100));
    expect(lastView(f)?.pose.yaw).toBeCloseTo(yaw);
    fireEvent.pointerUp(stage(), at(100, 100));
    expect(f.presses).toEqual([]);
  });

  it('T during a drag turns back, whatever the hand still does', async () => {
    const { f } = await standing();
    fireEvent.pointerDown(stage(), at(100, 100));
    fireEvent.pointerMove(stage(), at(140, 100));
    fireEvent.keyDown(scene(), { key: 't' });
    pass(200);
    fireEvent.pointerMove(stage(), at(180, 100));
    expect(stage()).not.toHaveAttribute('data-dragging');
    pass(500);
    expect(lastView(f)?.t).toBe(0);
    act(f.draw);
    expect(state()).toBe('flat');
  });

  it('a press asks which box, and the page is told', async () => {
    const onSelect = vi.fn();
    const { f } = await standing(undefined, { onSelect });
    fireEvent.pointerDown(stage(), at(100, 90));
    fireEvent.pointerUp(stage(), at(101, 90));
    expect(f.presses).toEqual([[101, 90]]);
    f.tell('box', { id: 4, click: true });
    expect(onSelect).toHaveBeenCalledWith(4);
  });

  it('hovers only while it stands, and tells where', async () => {
    const onHover = vi.fn();
    const { f } = await standing(undefined, { onHover });
    fireEvent.pointerMove(stage(), at(30, 40));
    expect(f.points).toEqual([{ x: 30, y: 40 }]);
    act(() => {
      f.tell('box', { id: 7, click: false });
    });
    expect(onHover).toHaveBeenCalledWith(7, { x: 30, y: 40 });
    fireEvent.pointerLeave(stage());
    expect(f.points.at(-1)).toBeNull();
  });

  it('the wheel brings nearer and is not the page’s', async () => {
    const { f } = await standing();
    const prevented = !fireEvent.wheel(stage(), { deltaY: -100, clientX: 400, clientY: 200 });
    expect(prevented).toBe(true);
    expect(lastView(f)?.pose.distance).toBeCloseTo(0.88);
  });

  it('two fingers bring nearer', async () => {
    const { f } = await standing();
    fireEvent.pointerDown(stage(), at(300, 200));
    fireEvent.pointerDown(stage(), at(400, 200, { pointerId: 2 }));
    fireEvent.pointerMove(stage(), at(500, 200, { pointerId: 2 }));
    expect(lastView(f)?.pose.distance).toBeCloseTo(0.5);
  });

  it('keys: near, far, Shift and arrows, Home; other keys are the page’s', async () => {
    const { f } = await standing();
    fireEvent.keyDown(scene(), { key: '+' });
    expect(lastView(f)?.pose.distance).toBeCloseTo(0.8);
    fireEvent.keyDown(scene(), { key: 'ArrowRight', shiftKey: true });
    expect(lastView(f)?.pose.target[0]).toBeGreaterThan(0);
    fireEvent.keyDown(scene(), { key: 'Home' });
    pass(400);
    expect(lastView(f)?.pose.distance).toBe(1);
    const n = f.views.length;
    expect(fireEvent.keyDown(scene(), { key: 'PageDown' })).toBe(true);
    expect(f.views).toHaveLength(n);
  });

  it('arrows turn, but not from the switch, which has its own use for them', async () => {
    const { f } = await standing();
    const home = lastView(f)?.pose;
    if (home === undefined) throw new Error('no view');
    // As the hand to the left: the scene's right side comes to the front.
    expect(fireEvent.keyDown(scene(), { key: 'ArrowRight' })).toBe(false);
    expect(lastView(f)?.pose.yaw).toBeCloseTo(home.yaw + 0.1);
    fireEvent.keyDown(scene(), { key: 'ArrowUp' });
    expect(lastView(f)?.pose.pitch).toBeCloseTo(home.pitch + 0.1);
    expect(lastView(f)?.pose.target).toEqual(home.target);
    const n = f.views.length;
    fireEvent.keyDown(screen.getByRole('radio', { name: '3D' }), { key: 'ArrowRight' });
    expect(f.views).toHaveLength(n);
  });
});

describe('names', () => {
  it('go where the engine says; floors are named once it stands', async () => {
    const { f } = await standing();
    const places = map.spec.labels.map((_, i): [number, number, 1] => [
      60 + 90 * (i % 8),
      30 + 40 * Math.floor(i / 8),
      1,
    ]);
    act(() => {
      f.tell('places', [...places, [700, 300, 1]]);
    });
    const search = screen.getByText('search');
    expect(search.style.visibility).toBe('inherit');
    expect(search.style.transform).toBe('translate(485px, 22px)');
    expect(screen.getByText('Entry').style.transform).toBe('translate(642px, 292px)');
    expect(screen.getByText('1 call in').style.visibility).toBe('hidden');
  });
});

describe('without the engine', () => {
  it('3D is off and says why', async () => {
    const onPose = vi.fn();
    show(fakeBoxEngine('unsupported-browser'), { onPose });
    await press3d();
    expect(screen.getByRole('radio', { name: '3D' })).toBeDisabled();
    expect(screen.getByText('3D needs the GPU engine')).toBeInTheDocument();
    expect(scene()).toHaveAttribute('data-engine-reason', 'unsupported-browser');
    expect(onPose.mock.calls).toEqual([['stand'], ['plan']]);
    expect(flat()).not.toHaveAttribute('data-behind');
    fireEvent.keyDown(scene(), { key: 't' });
    expect(onPose).toHaveBeenCalledTimes(2);
  });

  it('an engine that begins again gets the scene on a new canvas, as it stood', async () => {
    const { f, engine } = await standing();
    const old = f.canvas;
    act(f.draw);
    await act(async () => {
      f.fail('restart');
      await Promise.resolve();
    });
    // Until the new picture is there the page's own one is seen.
    expect(flat()).not.toHaveAttribute('data-behind');
    const g = engine.frames[1];
    if (g === undefined) throw new Error('no second frame');
    expect(old.isConnected).toBe(false);
    expect(g.canvas.isConnected).toBe(true);
    expect(g.sent[0]?.frame).toBe(map.frame);
    expect(lastView(g)?.t).toBe(1);
    act(g.draw);
    expect(state()).toBe('shown');
    expect(g.canvas.style.visibility).toBe('');
  });

  it('WebGPU lost and WebGL2 in its place: the scene goes on there', async () => {
    const { f, engine } = await standing();
    await act(async () => {
      f.fail('tier');
      await Promise.resolve();
    });
    expect(engine.asked).toBe(2);
    act(() => engine.frames[1]?.draw());
    expect(state()).toBe('shown');
    expect(screen.getByRole('radio', { name: '3D' })).toBeEnabled();
  });

  it('begins again while it turns back: it lies flat', async () => {
    const { f, engine } = await standing();
    fireEvent.keyDown(scene(), { key: 't' });
    pass(200);
    await act(async () => {
      f.fail('restart');
      await Promise.resolve();
    });
    pass(600);
    expect(state()).toBe('flat');
    expect(engine.frames).toHaveLength(1);
    await press3d();
    expect(engine.frames[1]?.views.map((v) => v.t)).toEqual([0]);
  });

  it('an engine that died while the scene lay flat is not waited for', async () => {
    const engine = fakeBoxEngine();
    const { page } = await standing(engine);
    again(page, engine, { frame: { ...map.frame, id: new Uint32Array(10_001) } });
    engine.off = 'trap';
    await act(async () => {
      again(page, engine, {});
      await Promise.resolve();
    });
    expect(state()).toBe('off');
    expect(scene()).toHaveAttribute('data-engine-reason', 'trap');
  });

  it('when the picture goes nothing is under the pointer any more', async () => {
    const onHover = vi.fn();
    const { f } = await standing(undefined, { onHover });
    const place = stage();
    fireEvent.pointerMove(place, { clientX: 30, clientY: 40, pointerId: 1 });
    act(() => {
      f.tell('box', { id: 7, click: false });
    });
    expect(place).toHaveAttribute('data-box');
    act(() => {
      f.fail('trap');
    });
    expect(onHover).toHaveBeenLastCalledWith(null, { x: 30, y: 40 });
    expect(place).not.toHaveAttribute('data-box');
  });

  it('one that fails brings the flat picture back', async () => {
    const { f } = await standing();
    act(() => {
      f.fail('trap');
    });
    expect(state()).toBe('off');
    expect(flat()).not.toHaveAttribute('data-behind');
    expect(screen.getByRole('radio', { name: '3D' })).toBeDisabled();
  });

  it('content that is too much while it stands brings the flat picture back', async () => {
    const engine = fakeBoxEngine();
    const { page, f } = await standing(engine);
    page.rerender(
      <ChartEngineContext.Provider value={engine}>
        <Page frame={{ ...map.frame, id: new Uint32Array(10_001) }} />
      </ChartEngineContext.Provider>,
    );
    expect(f.disposed).toBe(true);
    expect(state()).toBe('flat');
    expect(flat()).not.toHaveAttribute('data-behind');
  });

  it('content that is wrong while it stands is said, and the next that is right stands up', async () => {
    const engine = fakeBoxEngine();
    const { page } = await standing(engine);
    const box = map.frame.box.slice();
    box[3] = NaN;
    again(page, engine, { frame: { ...map.frame, box } });
    expect(state()).toBe('flat');
    expect(flat()).not.toHaveAttribute('data-behind');
    expect(screen.getByText('3D can’t show this: a number is missing or wrong')).toBeVisible();
    const right = { ...map.frame };
    await act(async () => {
      again(page, engine, { frame: right });
      await Promise.resolve();
    });
    const g = engine.frames[1];
    if (g === undefined) throw new Error('no second frame');
    expect(g.sent[0]?.frame).toBe(right);
    act(g.draw);
    expect(state()).toBe('shown');
  });

  it('an empty map says that there is nothing to show', () => {
    const { x0, z0, z1 } = map.spec.span;
    show(fakeBoxEngine(), { spec: { ...map.spec, span: { x0, z0, x1: x0, z1 } } });
    expect(screen.getByText('There is nothing to show in 3D')).toBeVisible();
    expect(screen.getByRole('radio', { name: '3D' })).toBeDisabled();
  });

  it('two floors of one name are two', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const floors = [
      { y: 0, name: 'db' },
      { y: 2, name: 'db' },
    ];
    show(fakeBoxEngine(), { spec: { ...map.spec, floors } });
    expect(screen.getAllByText('db')).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });

  it('too much is refused at the seam, in words', () => {
    show(fakeBoxEngine(), { frame: { ...map.frame, id: new Uint32Array(10_001) } });
    expect(screen.getByText('This is more than 3D can show: more than 10000 boxes')).toBeVisible();
    expect(screen.getByRole('radio', { name: '3D' })).toBeDisabled();
  });
});
