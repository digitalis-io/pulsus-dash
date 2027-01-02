// unit:log-scroll-input (T26 §10, #379): `LogStream` in jsdom, 10⁶ rows held, viewport 800 × 240,
// fake animation frames and clock, minimap off: wheel, glides, the end clamp, touch and pen,
// nested scrollers, keys and the scrollbar (T26-062 to T26-066, T26-068).
import { act, fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSynthLogApi } from '../dev/logSynth';
import { TimeZoneContext } from '../state/timeZone';
import { setMotionPref } from '../theme/motion';
import { installLayout } from '../test/fakeLayout';
import { frames, logPos } from '../test/logScroll';
import { LogPager, type LogPagerInput } from './logPager';
import { LogStream, type LogStreamHandle, type LogStreamProps } from './LogStream';
import type { FrameSample } from './useLogScroll';
import type { ScrollPos } from './viewport';

const input: LogPagerInput = {
  tenant: 'demo',
  query: '{app="x"}',
  fromMs: 1767225600000,
  toMs: 1767229200000,
  widthPx: 800,
  direction: 'backward',
};

const VP = 240;
const N = 1_000_000;
/** The end of 10⁶ rows and the 40 px tail sentinel in 240 px. */
const END: ScrollPos = { index: 999_991, offset: 16 };

/** A synth pager with `pages` pages of 1 000 loaded (latency 0). */
async function synthPager(pages: number, total: number, entries?: number) {
  const synth = createSynthLogApi({ total });
  const pager = new LogPager(synth, input, entries === undefined ? {} : { entries });
  await pager.start();
  for (let i = 1; i < pages; i += 1) await pager.loadTail();
  return { synth, pager };
}

let big: LogPager;
beforeAll(async () => {
  big = (await synthPager(1000, N)).pager;
}, 120_000);
afterAll(() => {
  big.dispose();
});

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: VP });
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  setMotionPref('system');
  restore();
});

function mount(p: Partial<LogStreamProps> = {}) {
  const samples: FrameSample[] = [];
  const ref = createRef<LogStreamHandle>();
  const props: LogStreamProps = {
    pager: big,
    label: 'Log lines',
    wrap: false,
    minimap: false,
    onWrapChange: vi.fn(),
    onDirectionChange: vi.fn(),
    onRerun: vi.fn(),
    onFrame: (s) => samples.push(s),
    ref,
    ...p,
  };
  const ui = (q: Partial<LogStreamProps>) => (
    <TimeZoneContext.Provider value="UTC">
      <LogStream {...props} {...q} />
    </TimeZoneContext.Provider>
  );
  const r = render(ui({}));
  const handle = (): LogStreamHandle => {
    if (ref.current === null) throw new Error('no handle');
    return ref.current;
  };
  return {
    ...r,
    samples,
    handle,
    rerenderWith: (q: Partial<LogStreamProps>) => {
      r.rerender(ui(q));
    },
  };
}

const viewport = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-log-scroller=""]');
  if (el === null) throw new Error('no viewport');
  return el;
};
const pos = (): ScrollPos => logPos(viewport());
/** The position in pixels from the top (24 px rows). */
const px = (): number => pos().index * 24 + pos().offset;

interface WheelOpts {
  readonly dx?: number;
  readonly mode?: number;
  readonly ctrl?: boolean;
  readonly target?: Element;
}
/** Dispatches a wheel event; true when it was prevented. */
function wheel(dy: number, o: WheelOpts = {}): boolean {
  const e = new WheelEvent('wheel', {
    deltaY: dy,
    deltaX: o.dx ?? 0,
    deltaMode: o.mode ?? 0,
    ctrlKey: o.ctrl ?? false,
    bubbles: true,
    cancelable: true,
  });
  (o.target ?? viewport()).dispatchEvent(e);
  return e.defaultPrevented;
}

const advance = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

function pointer(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  y: number,
  o: {
    kind?: string;
    target?: Element;
    buttons?: number;
    x?: number;
    /** When the finger was there, if the page hears of it only later. */
    at?: number;
    /** The moves that the browser gives as this one: y and when. */
    of?: readonly (readonly [y: number, at: number])[];
  } = {},
): void {
  const e = new PointerEvent(type, {
    clientX: o.x ?? 400,
    clientY: y,
    pointerId: 7,
    pointerType: o.kind ?? 'touch',
    isPrimary: true,
    button: 0,
    buttons: o.buttons ?? (type === 'pointerup' || type === 'pointercancel' ? 0 : 1),
    bubbles: true,
    cancelable: true,
  });
  const at = (ev: PointerEvent, t: number): PointerEvent =>
    Object.defineProperty(ev, 'timeStamp', { value: t });
  at(e, o.at ?? performance.now());
  const { of } = o;
  if (of !== undefined)
    e.getCoalescedEvents = () =>
      of.map(([cy, t]) => at(new PointerEvent(type, { clientY: cy, pointerId: 7 }), t));
  act(() => {
    (o.target ?? viewport()).dispatchEvent(e);
  });
}

const key = (k: string, target: Element = viewport(), shift = false): void => {
  act(() => {
    fireEvent.keyDown(target, { key: k, shiftKey: shift });
  });
};

/** A row's top in the viewport: its CSSOM `top` plus the layer's `translateY`. */
function screenTop(el: Element | null): number {
  const layer = document.querySelector<HTMLElement>('[data-log-layer]');
  const ty = Number(/translateY\((-?[\d.e+-]+)px\)/.exec(layer?.style.transform ?? '')?.[1] ?? 0);
  return parseFloat((el as HTMLElement | null)?.style.top ?? 'NaN') + ty;
}

describe('unit:log-scroll-input', () => {
  it('wheel: per-frame sum, prevented only when the list moves or within the latch', () => {
    const { samples } = mount();
    // At the top a wheel up moves nothing: it is left to the page.
    expect(wheel(-30)).toBe(false);
    expect(wheel(10)).toBe(true);
    expect(wheel(10)).toBe(true);
    expect(wheel(10)).toBe(true);
    frames(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.input).toBe(30);
    expect(samples[0]?.moved).toBe(30);
    expect(samples[0]?.wheelTs).toHaveLength(3);
    expect(pos()).toEqual({ index: 1, offset: 6 });
    expect(wheel(-30)).toBe(true);
    frames(1);
    expect(pos()).toEqual({ index: 0, offset: 0 });
    // The latch: the list moved within 300 ms of this wheel sequence.
    expect(wheel(-30)).toBe(true);
    frames(1);
    advance(301);
    expect(wheel(-30)).toBe(false);
    // Pinch zoom and sideways wheels are not the list's.
    expect(wheel(30, { ctrl: true })).toBe(false);
    expect(wheel(10, { dx: 50 })).toBe(false);
    frames(3);
    expect(pos()).toEqual({ index: 0, offset: 0 });
  });

  it('glide: a notch eases over motion.fast and extends the run; reduced motion jumps', () => {
    const { samples } = mount();
    expect(wheel(100)).toBe(true);
    frames(1);
    expect(samples[0]?.moved).toBeGreaterThan(0);
    expect(samples[0]?.moved).toBeLessThan(100);
    frames(9);
    expect(px()).toBeCloseTo(100, 6);
    // A second notch 48 ms into a run extends it.
    const start = px();
    wheel(100);
    frames(3);
    wheel(100);
    frames(20);
    expect(px() - start).toBeCloseTo(200, 6);
    setMotionPref('reduced');
    const before = px();
    wheel(100);
    frames(1);
    expect(px() - before).toBeCloseTo(100, 6);
  });

  it('clamp, both ends: motion stops at the first row and at the end, once', async () => {
    const m = mount();
    act(() => {
      m.handle().scrollBy(5 * 24);
    });
    key('PageUp');
    frames(20);
    expect(pos()).toEqual({ index: 0, offset: 0 });
    expect(m.samples.filter((s) => s.clamped)).toHaveLength(1);
    let n = m.samples.length;
    frames(10);
    expect(m.samples).toHaveLength(n);

    act(() => {
      m.handle().scrollBy(30_000_000);
      m.handle().scrollBy(-48);
    });
    key('PageDown');
    frames(20);
    expect(pos()).toEqual(END);
    expect(m.samples.filter((s) => s.clamped)).toHaveLength(2);
    n = m.samples.length;
    frames(10);
    expect(m.samples).toHaveLength(n);

    // Momentum at +2 px/ms 72 px before the end: a touch fling down the list.
    act(() => {
      m.handle().scrollBy(-72);
    });
    pointer('pointerdown', 500);
    for (let k = 1; k <= 4; k += 1) {
      advance(5);
      pointer('pointermove', 500 - 10 * k);
    }
    pointer('pointerup', 460);
    frames(30);
    expect(pos()).toEqual(END);
    expect(m.samples.filter((s) => s.clamped)).toHaveLength(3);
    m.unmount();

    // Momentum at −2 px/ms from row 3 of a list whose head was evicted: the top, then a head
    // page lands; the top row keeps its ordinal and no frame runs.
    vi.useFakeTimers({
      toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout'],
    });
    const { synth, pager } = await synthPager(5, 50_000, 3_000);
    synth.latencyMs = 500;
    expect(pager.buffer.firstOrd).toBe(2_000);
    const h = mount({ pager });
    act(() => {
      h.handle().scrollBy(3 * 24 + 40 - 24);
    });
    pointer('pointerdown', 100);
    for (let k = 1; k <= 4; k += 1) {
      advance(5);
      pointer('pointermove', 100 + 10 * k);
    }
    pointer('pointerup', 140);
    frames(5);
    expect(pos()).toEqual({ index: 0, offset: 0 });
    expect(h.samples.filter((s) => s.clamped)).toHaveLength(1);
    const ord = h.handle().position().ord;
    const count = h.samples.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(pager.buffer.firstOrd).toBe(1_000);
    expect(h.handle().position().ord).toBe(ord);
    expect(h.samples).toHaveLength(count);
    pager.dispose();
  });

  it.each(['touch', 'pen'])(
    '%s: a drag moves the list 1:1, momentum after; a press stops it',
    (kind) => {
      const m = mount();
      act(() => {
        m.handle().scrollToIndex(1_000);
      });
      const start = px();
      pointer('pointerdown', 500, { kind });
      for (let k = 1; k <= 10; k += 1) {
        advance(10);
        pointer('pointermove', 500 - 30 * k, { kind });
      }
      frames(1);
      expect(px() - start).toBeCloseTo(300, 6);
      pointer('pointerup', 200, { kind });
      frames(7);
      expect(px() - start).toBeGreaterThan(300);
      // A press stops the momentum.
      pointer('pointerdown', 300, { kind });
      const held = px();
      frames(5);
      expect(px()).toBe(held);
      pointer('pointerup', 300, { kind });
      // And a key.
      pointer('pointerdown', 500, { kind });
      for (let k = 1; k <= 10; k += 1) {
        advance(10);
        pointer('pointermove', 500 - 30 * k, { kind });
      }
      pointer('pointerup', 200, { kind });
      frames(2);
      key('Shift');
      const kept = px();
      frames(5);
      expect(px()).toBe(kept);
    },
  );

  it('nested routing: the inner scroller first, the list from the next event', async () => {
    const lines = createSynthLogApi({ total: 2_000, lineLength: 4_000 });
    const pager = new LogPager(lines, input);
    await pager.start();
    mount({ pager, wrap: true });
    const line = document.querySelector<HTMLElement>('[data-log-row] [data-log-nested]');
    expect(line, 'a wrapped line is a nested scroller').not.toBeNull();
    if (line === null) return;
    Object.defineProperty(line, 'scrollHeight', { configurable: true, value: 2_400 });
    Object.defineProperty(line, 'clientHeight', { configurable: true, value: 600 });
    line.scrollTop = 0;
    expect(pos()).toEqual({ index: 0, offset: 0 });
    expect(wheel(100, { target: line })).toBe(false);
    frames(2);
    expect(pos()).toEqual({ index: 0, offset: 0 });
    // At its bottom (1 800 of 2 400 − 600) the next event is the list's.
    line.scrollTop = 1_800;
    expect(wheel(30, { target: line })).toBe(true);
    frames(1);
    expect(pos()).toEqual({ index: 0, offset: 30 });
    // A touch drag over the line scrolls the line, not the list.
    line.scrollTop = 0;
    pointer('pointerdown', 400, { target: line });
    for (let k = 1; k <= 4; k += 1) {
      advance(10);
      pointer('pointermove', 400 - 25 * k, { target: line });
    }
    pointer('pointercancel', 300, { target: line });
    frames(3);
    expect(line.scrollTop).toBe(100);
    expect(pos()).toEqual({ index: 0, offset: 30 });
    pager.dispose();
  });

  /** How far a list goes on after the finger's lift; `late`: how the page hears of the moves. */
  const flung = (late: (t0: number) => void): number => {
    const m = mount();
    act(() => {
      m.handle().scrollToIndex(1_000);
    });
    late(performance.now());
    frames(1);
    const start = px();
    frames(200);
    const gone = px() - start;
    m.unmount();
    return gone;
  };

  it('a fling has the speed of the finger, however late the page hears of it (T26-063)', () => {
    // A move each 10 ms: 30 px slowly, then 200 px within 40 ms, and lifted 5 ms on.
    const path = Array.from(
      { length: 34 },
      (_, i) => [499 - i - 49 * Math.max(0, i - 29), 10 * (i + 1)] as const,
    );
    const [end = 0] = path.at(-1) ?? [];
    const inTime = flung((t0) => {
      pointer('pointerdown', 500);
      for (const [y, t] of path) {
        advance(10);
        pointer('pointermove', y, { at: t0 + t });
      }
      advance(5);
      pointer('pointerup', end);
    });
    expect(inTime).toBeGreaterThan(500);
    const near = (gone: number): void => {
      expect(Math.abs(gone / inTime - 1)).toBeLessThan(0.05);
    };
    // The page is busy before it hears of the lift.
    near(
      flung((t0) => {
        pointer('pointerdown', 500);
        for (const [y, t] of path) {
          advance(10);
          pointer('pointermove', y, { at: t0 + t });
        }
        advance(400);
        pointer('pointerup', end, { at: t0 + 345 });
      }),
    );
    // It hears of everything at once, and of the moves as one.
    near(
      flung((t0) => {
        pointer('pointerdown', 500, { at: t0 });
        advance(900);
        pointer('pointermove', end, { at: t0 + 340, of: path.map(([y, t]) => [y, t0 + t]) });
        pointer('pointerup', end, { at: t0 + 345 });
      }),
    );
  });

  it('a finger that rests before it lifts flings nothing, also when the page is late', () => {
    const gone = flung((t0) => {
      pointer('pointerdown', 500, { at: t0 });
      advance(900);
      pointer('pointermove', 300, { at: t0 + 40 });
      pointer('pointerup', 300, { at: t0 + 400 });
    });
    expect(gone).toBe(0);
  });

  it('a wheel over a nested scroller stops a running fling (T26-063)', async () => {
    const lines = createSynthLogApi({ total: 2_000, lineLength: 4_000 });
    const pager = new LogPager(lines, input);
    await pager.start();
    mount({ pager, wrap: true });
    const line = document.querySelector<HTMLElement>('[data-log-row] [data-log-nested]');
    expect(line, 'a wrapped line is a nested scroller').not.toBeNull();
    if (line === null) return;
    Object.defineProperty(line, 'scrollHeight', { configurable: true, value: 2_400 });
    Object.defineProperty(line, 'clientHeight', { configurable: true, value: 600 });
    line.scrollTop = 0;
    // A touch fling on the list (over the viewport, not the line).
    pointer('pointerdown', 500);
    for (let k = 1; k <= 10; k += 1) {
      advance(10);
      pointer('pointermove', 500 - 30 * k);
    }
    pointer('pointerup', 200);
    frames(2);
    const flinging = pos();
    frames(1);
    expect(pos(), 'the fling is running').not.toEqual(flinging);
    // A wheel over the line, which can scroll that way: the line's, not prevented; the fling stops.
    expect(wheel(100, { target: line })).toBe(false);
    frames(1);
    const held = pos();
    frames(5);
    expect(pos()).toEqual(held);
    pager.dispose();
  });

  it.each([
    ['ctrl', { ctrl: true }],
    ['sideways', { dx: 50 }],
  ] as const)('a %s wheel stops a running fling and is left alone (T26-063)', (_, o) => {
    const m = mount();
    act(() => {
      // Mid-list, so the fling has room.
      m.handle().scrollToIndex(1_000);
    });
    pointer('pointerdown', 500);
    for (let k = 1; k <= 10; k += 1) {
      advance(10);
      pointer('pointermove', 500 - 30 * k);
    }
    pointer('pointerup', 200);
    frames(2);
    const flinging = pos();
    frames(1);
    expect(pos(), 'the fling is running').not.toEqual(flinging);
    expect(wheel(10, o)).toBe(false);
    frames(1);
    const held = pos();
    frames(5);
    expect(pos()).toEqual(held);
  });

  it.each(['full', 'reduced'] as const)(
    'keys (%s motion): the viewport and a focused row',
    (motion) => {
      if (motion === 'reduced') setMotionPref('reduced');
      const onInspect = vi.fn();
      mount({ onInspect });
      const settle = () => {
        frames(20);
      };
      key('ArrowDown');
      settle();
      expect(px()).toBe(24);
      key('PageDown');
      settle();
      expect(px()).toBe(24 + 216);
      key(' ');
      settle();
      expect(px()).toBe(24 + 432);
      key(' ', viewport(), true);
      settle();
      expect(px()).toBe(24 + 216);
      key('End');
      settle();
      expect(pos()).toEqual(END);
      const last = document.querySelector('[aria-posinset="1000000"]');
      expect(last).not.toBeNull();
      // The last row ends where the 40 px tail sentinel starts, at the bottom.
      expect(screenTop(last)).toBeCloseTo(VP - 40 - 24, 6);
      key('Home');
      settle();
      expect(pos()).toEqual({ index: 0, offset: 0 });

      // From a focused row: the same moves, then focus on a row in view.
      const row3 = document.querySelector<HTMLElement>('[data-log-row][data-ord="3"]');
      if (row3 === null) throw new Error('no row 3');
      act(() => {
        row3.focus();
      });
      key('ArrowDown', row3);
      expect(document.activeElement).toBe(document.querySelector('[data-log-row][data-ord="4"]'));
      settle();
      expect(px()).toBe(0);
      key('PageDown', document.activeElement ?? viewport());
      settle();
      expect(px()).toBe(216);
      const focused = (): number => Number((document.activeElement as HTMLElement).dataset['ord']);
      expect(focused()).toBe(9);
      key('End', document.activeElement ?? viewport());
      settle();
      expect(pos()).toEqual(END);
      expect(focused()).toBe(N - 1);
      key('Home', document.activeElement ?? viewport());
      settle();
      expect(pos()).toEqual({ index: 0, offset: 0 });
      expect(focused()).toBe(0);
      // Space on a row with an Inspector host inspects it and does not page.
      key(' ', document.activeElement ?? viewport());
      settle();
      expect(onInspect).toHaveBeenCalledTimes(1);
      expect(px()).toBe(0);
    },
  );

  it('scrollbar: hidden column, a 24 px thumb, one seek a frame, track pages', () => {
    const m = mount();
    const bar = document.querySelector<HTMLElement>('[data-log-scrollbar]');
    expect(bar).toHaveAttribute('aria-hidden', 'true');
    const thumb = document.querySelector<HTMLElement>('[data-log-scrollbar-thumb]');
    if (thumb === null) throw new Error('no thumb');
    expect(thumb.style.height).toBe('24px');
    const track = document.querySelector<HTMLElement>('[data-log-scrollbar-track]');
    if (track === null) throw new Error('no track');
    // A press below the thumb pages down.
    pointer('pointerdown', 200, { kind: 'mouse', target: track });
    pointer('pointerup', 200, { kind: 'mouse', target: track });
    frames(20);
    expect(px()).toBe(216);
    act(() => {
      m.handle().scrollToIndex(0);
    });
    // A drag: three moves in a frame are one seek, the last.
    pointer('pointerdown', 2, { kind: 'mouse', target: thumb });
    pointer('pointermove', 50, { kind: 'mouse', target: thumb });
    pointer('pointermove', 100, { kind: 'mouse', target: thumb });
    expect(px()).toBe(0);
    pointer('pointermove', 110, { kind: 'mouse', target: thumb });
    frames(1);
    // (110 − 2) / (240 − 24) of the way: half.
    expect(pos().index).toBe(Math.floor(0.5 * END.index + (0.5 * END.offset) / 24));
    pointer('pointermove', 240, { kind: 'mouse', target: thumb });
    frames(1);
    expect(pos()).toEqual(END);
    pointer('pointerup', 240, { kind: 'mouse', target: thumb });
    m.rerenderWith({ minimap: true });
    expect(document.querySelector('[data-log-scrollbar]')).toBeNull();
  });
});
