import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VisSpec } from '../api';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import { Canvas2DEngine } from './Canvas2DEngine';
import { viewportWatch } from './viewport';

const W0 = Date.UTC(2026, 10, 19, 12);
const MIN = 60_000;
const STAT: VisSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' } };

/** A 300 × 160 stat of 1, 3, 2 across an hour, drawn once. */
function stat(): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(STAT);
  h.frame.setData(seriesData(seriesFrame('k', [W0, W0 + 30 * MIN, W0 + 60 * MIN], [1, 3, 2])));
  h.frame.setTimeWindow({ fromMs: W0, toMs: W0 + 60 * MIN });
  h.frame.resize(300, 160, 1);
  h.flush();
  return h;
}

describe('unit:canvas2d-viewport (#296)', () => {
  it('a frame back in the viewport repaints its layer and its canvas from the stored inputs', () => {
    const h = stat();
    h.inView(true);
    expect(h.queued()).toBe(0);
    const drawn = h.drawn.length;
    h.layer().clearOps();
    h.visible().clearOps();
    // Out of view: nothing to draw yet. The browser may drop either bitmap meanwhile, silently.
    h.inView(false);
    expect(h.queued()).toBe(0);
    h.inView(true);
    expect(h.queued()).toBe(1);
    h.flush();
    expect(h.layer().calls('fillText')[0]?.args).toEqual(['2', 146.5, 44]);
    expect(h.layer().calls('stroke')).toHaveLength(2);
    expect(h.visible().calls('drawImage')).toHaveLength(1);
    expect(h.drawn.length).toBe(drawn + 1);
    // Each return repaints once more; staying in view does not.
    h.inView(true);
    expect(h.queued()).toBe(0);
    h.inView(false);
    h.inView(true);
    h.flush();
    expect(h.drawn.length).toBe(drawn + 2);
  });

  it('the first report in view draws nothing more than the first draw', () => {
    const h = stat();
    const drawn = h.drawn.length;
    h.inView(true);
    expect(h.queued()).toBe(0);
    expect(h.drawn.length).toBe(drawn);
  });

  it('watches the visible canvas from creation until dispose', () => {
    const h = stat();
    expect(h.watched()).toBe(1);
    h.inView(false);
    h.frame.dispose();
    expect(h.watched()).toBe(0);
    h.inView(true);
    expect(h.queued()).toBe(0);
  });
});

describe('unit:canvas2d-viewport-watch (#296)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type Cb = (entries: IntersectionObserverEntry[]) => void;
  class FakeIO {
    static made: FakeIO[] = [];
    readonly targets = new Set<Element>();
    constructor(
      readonly cb: Cb,
      readonly init: IntersectionObserverInit = {},
    ) {
      FakeIO.made.push(this);
    }
    observe(el: Element): void {
      this.targets.add(el);
    }
    unobserve(el: Element): void {
      this.targets.delete(el);
    }
    disconnect(): void {
      this.targets.clear();
    }
    fire(el: Element, isIntersecting: boolean): void {
      this.cb([{ target: el, isIntersecting } as unknown as IntersectionObserverEntry]);
    }
  }

  it('one observer of the viewport for every canvas, each reported to its own callback', () => {
    FakeIO.made = [];
    const watch = viewportWatch(FakeIO as unknown as typeof IntersectionObserver);
    const a = document.createElement('canvas');
    const b = document.createElement('canvas');
    const seenA: boolean[] = [];
    const seenB: boolean[] = [];
    const offA = watch(a, (v) => seenA.push(v));
    watch(b, (v) => seenB.push(v));
    expect(FakeIO.made).toHaveLength(1);
    const io = FakeIO.made[0];
    if (io === undefined) throw new Error('no observer');
    expect(io.init.root ?? null).toBeNull();
    expect(io.targets.size).toBe(2);
    io.fire(a, false);
    io.fire(b, true);
    expect(seenA).toEqual([false]);
    expect(seenB).toEqual([true]);
    offA();
    expect(io.targets.has(a)).toBe(false);
    io.fire(a, true);
    expect(seenA).toEqual([false]);
  });

  it('without IntersectionObserver nothing is reported and unwatch is a no-op', () => {
    const watch = viewportWatch(undefined);
    const seen: boolean[] = [];
    const off = watch(document.createElement('canvas'), (v) => seen.push(v));
    off();
    expect(seen).toEqual([]);
  });
});
