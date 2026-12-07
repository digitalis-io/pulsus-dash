import { act } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installIntersectionObserver,
  observedCount,
  setVisible,
  uninstallIntersectionObserver,
} from '../test/fakeIntersectionObserver';
import { renderRouted } from '../test/routedHarness';
import { BoardRunProvider } from './boardRun';
import { createVisibilityTracker, useInViewport, useInViewportRef } from './visibility';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('visibility tracker', () => {
  it('callbacks per target; unobserve on cleanup', () => {
    installIntersectionObserver();
    const tracker = createVisibilityTracker();
    const a = document.createElement('div');
    const b = document.createElement('div');
    const seenA: boolean[] = [];
    const seenB: boolean[] = [];
    const offA = tracker.observe(a, (v) => seenA.push(v));
    tracker.observe(b, (v) => seenB.push(v));
    expect(observedCount()).toBe(2);
    expect(seenA).toEqual([]);
    setVisible(a, true);
    setVisible(b, true);
    setVisible(a, false);
    expect(seenA).toEqual([true, false]);
    expect(seenB).toEqual([true]);
    offA();
    expect(observedCount()).toBe(1);
    setVisible(a, true);
    expect(seenA).toEqual([true, false]);
    tracker.disconnect();
    expect(observedCount()).toBe(0);
  });

  it('absent observer: visible at once', () => {
    uninstallIntersectionObserver();
    const tracker = createVisibilityTracker();
    const seen: boolean[] = [];
    tracker.observe(document.createElement('div'), (v) => seen.push(v));
    expect(seen).toEqual([true]);
  });

  it('useInViewport: false until reported, then follows', () => {
    installIntersectionObserver();
    const states: boolean[] = [];
    function Probe({ el }: { el: Element | null }) {
      states.push(useInViewport(el));
      return null;
    }
    const host = document.createElement('div');
    document.body.append(host);
    const { view } = renderRouted(
      <BoardRunProvider tenant="demo" vars={new Map()} timeReady={false}>
        <Probe el={host} />
      </BoardRunProvider>,
      { url: '/?from=now-1h&to=now&refresh=off' },
    );
    expect(states.at(-1)).toBe(false);
    expect(observedCount()).toBe(1);
    setVisible(host, true);
    expect(states.at(-1)).toBe(true);
    view.unmount();
    expect(observedCount()).toBe(0);
    host.remove();
  });

  it('#649: an element already in the viewport is visible at once; one below it waits for the observer', () => {
    installIntersectionObserver();
    const tracker = createVisibilityTracker();
    const inView = document.createElement('div');
    const below = document.createElement('div');
    const empty = document.createElement('div');
    vi.spyOn(inView, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 300,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
    } as DOMRect);
    vi.spyOn(below, 'getBoundingClientRect').mockReturnValue({
      top: window.innerHeight + 10,
      bottom: window.innerHeight + 210,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
    } as DOMRect);
    const seen = { inView: [] as boolean[], below: [] as boolean[], empty: [] as boolean[] };
    tracker.observe(inView, (v) => seen.inView.push(v));
    tracker.observe(below, (v) => seen.below.push(v));
    tracker.observe(empty, (v) => seen.empty.push(v));
    expect(seen).toEqual({ inView: [true], below: [], empty: [] });
    // The observer still reports every change after the seed.
    setVisible(below, true);
    setVisible(inView, false);
    expect(seen).toEqual({ inView: [true, false], below: [true], empty: [] });
  });

  it('#649: useInViewport is true on the render after mount for a panel in view', () => {
    installIntersectionObserver();
    const states: boolean[] = [];
    function Probe({ el }: { el: Element | null }) {
      states.push(useInViewport(el));
      return null;
    }
    const host = document.createElement('div');
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 200,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
    } as DOMRect);
    document.body.append(host);
    const { view } = renderRouted(
      <BoardRunProvider tenant="demo" vars={new Map()} timeReady={false}>
        <Probe el={host} />
      </BoardRunProvider>,
      { url: '/?from=now-1h&to=now&refresh=off' },
    );
    expect(states.at(-1)).toBe(true);
    view.unmount();
    host.remove();
  });

  it('#649: useInViewportRef reports a panel in view on the first render after its commit, and stops on detach', () => {
    installIntersectionObserver();
    const states: boolean[] = [];
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 200,
      left: 0,
      right: 400,
      width: 400,
      height: 200,
    } as DOMRect);
    let setOn: (on: boolean) => void = () => undefined;
    function Probe() {
      const [on, set] = useState(true);
      setOn = set;
      const [ref, visible] = useInViewportRef();
      states.push(visible);
      return on ? <div ref={ref} /> : null;
    }
    const { view } = renderRouted(
      <BoardRunProvider tenant="demo" vars={new Map()} timeReady={false}>
        <Probe />
      </BoardRunProvider>,
      { url: '/?from=now-1h&to=now&refresh=off' },
    );
    // The mount render, then one render with the seed: no frame and no effect in between.
    expect(states.indexOf(true)).toBeGreaterThan(0);
    expect(states.indexOf(true)).toBeLessThanOrEqual(2);
    expect(observedCount()).toBe(1);
    act(() => {
      setOn(false);
    });
    expect(observedCount()).toBe(0);
    view.unmount();
  });
});
