import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { scriptedRange } from '../test/rangeApi';
import { armOnGesture, armingEvent, markContext, watchForeground } from './rangeContext';
import { createScheduler } from './rangeScheduler';
import { CONTEXT_QUIET_MS, createRangeStore } from './rangeStore';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const p = new Promise<T>((r) => {
    resolve = r;
  });
  return { p, resolve };
}

describe('rangeContext (#562)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  /** `<div data-chart-frame><canvas/></div><input/><p/>` in the body. */
  const fixture = () => {
    const frame = document.createElement('div');
    frame.setAttribute('data-chart-frame', '');
    const canvas = document.createElement('canvas');
    frame.append(canvas);
    const input = document.createElement('input');
    input.type = 'text';
    const p = document.createElement('p');
    document.body.replaceChildren(frame, input, p);
    return { canvas, input, p };
  };

  it('X1 foreground follows panel queries', async () => {
    const qc = new QueryClient();
    const calls: boolean[] = [];
    const stop = watchForeground(qc, {
      setForeground: (b) => {
        calls.push(b);
      },
    });
    await flush();
    expect(calls).toEqual([false]);
    // An events query alone never counts.
    const ev = deferred<number>();
    const pe = qc.query({ queryKey: ['data', 'events', 'demo', 'x'], queryFn: () => ev.p });
    await flush();
    expect(calls.includes(true)).toBe(false);
    ev.resolve(1);
    await pe;
    await flush();
    expect(calls.includes(true)).toBe(false);
    // A panel query: true while it fetches, false after.
    const d = deferred<number>();
    const pp = qc.query({ queryKey: ['data', 'panel', 'demo', 'p1', 'up'], queryFn: () => d.p });
    await flush();
    expect(calls.at(-1)).toBe(true);
    d.resolve(1);
    await pp;
    await flush();
    expect(calls[0]).toBe(false);
    expect(calls.includes(true)).toBe(true);
    expect(calls.at(-1)).toBe(false);
    // An Explore query counts too.
    const e = deferred<number>();
    const px = qc.query({ queryKey: ['data', 'explore', 'demo', 'up'], queryFn: () => e.p });
    await flush();
    expect(calls.at(-1)).toBe(true);
    e.resolve(1);
    await px;
    await flush();
    expect(calls.at(-1)).toBe(false);
    stop();
  });

  it('X2 arming events', () => {
    const { canvas, input, p } = fixture();
    const seen: boolean[] = [];
    const onEvent = (e: Event): void => {
      seen.push(armingEvent(e));
    };
    for (const t of ['pointerdown', 'wheel', 'keydown']) {
      document.addEventListener(t, onEvent, { capture: true });
    }
    const last = (): boolean | undefined => seen.at(-1);
    try {
      canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(last()).toBe(true);
      p.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(last()).toBe(false);
      for (const mod of ['altKey', 'metaKey', 'ctrlKey'] as const) {
        canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, [mod]: true, deltaY: 10 }));
        expect(last(), mod).toBe(true);
      }
      canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 10 }));
      expect(last()).toBe(false);
      p.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true, deltaY: 10 }));
      expect(last()).toBe(false);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, code: 'Minus' }));
      expect(last()).toBe(true);
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, code: 'Minus' }));
      expect(last()).toBe(false);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, code: 'KeyA' }));
      expect(last()).toBe(false);
      expect(seen).toHaveLength(10);
    } finally {
      for (const t of ['pointerdown', 'wheel', 'keydown']) {
        document.removeEventListener(t, onEvent, { capture: true });
      }
    }
  });

  it('X2 armOnGesture arms the ladder', () => {
    const { canvas, p } = fixture();
    let armed = 0;
    const stop = armOnGesture(document, {
      armLadder: () => {
        armed++;
      },
    });
    p.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(armed).toBe(0);
    canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(armed).toBe(1);
    stop();
    canvas.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(armed).toBe(1);
  });

  it('X3 attributes mirror the gate', () => {
    let now = 0;
    const q: { at: number; f: () => void; id: number }[] = [];
    let id = 0;
    const timers = {
      set(f: () => void, ms: number) {
        q.push({ at: now + ms, f, id: ++id });
        return id;
      },
      clear(h: unknown) {
        const i = q.findIndex((x) => x.id === h);
        if (i >= 0) q.splice(i, 1);
      },
    };
    const advance = (ms: number): void => {
      now += ms;
      for (const x of q.filter((y) => y.at <= now)) {
        q.splice(q.indexOf(x), 1);
        x.f();
      }
    };
    const store = createRangeStore({
      api: scriptedRange(),
      scheduler: createScheduler(),
      timers,
      context: 'gated',
    });
    const el = document.createElement('div');
    const stop = markContext(store, el);
    const attrs = () => [el.dataset.rangeContext, el.dataset.rangeLadder];
    expect(attrs()).toEqual(['held', 'off']);
    store.setForeground(false);
    advance(CONTEXT_QUIET_MS);
    expect(attrs()).toEqual(['open', 'off']);
    store.armLadder();
    expect(attrs()).toEqual(['open', 'armed']);
    stop();
  });
});
