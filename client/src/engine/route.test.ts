import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import type { FrameData, FrameEvents, FrameInit, VisSpec } from './api';
import { RoutingEngine, type WasmBackend } from './route';
import type { EngineFrame } from './wasm/frame';

const LINE_A: VisSpec = { kind: 'line', title: 'A', unit: { kind: 'none' } };
const LINE_B: VisSpec = { kind: 'line', title: 'B', unit: { kind: 'none' } };
const BARS: VisSpec = {
  kind: 'bars',
  title: 'C',
  unit: { kind: 'none' },
  stacking: 'normal',
  categoryLabel: 'level',
  categoryOrder: [],
};
const GEO: VisSpec = {
  kind: 'geomap',
  title: 'Map',
  unit: { kind: 'none' },
  view: null,
  motion: 'ease',
  size: { by: 'value', min: 4, max: 20 },
  colour: 'group',
  symbol: 'circle',
  labels: 'auto',
  cluster: true,
  wheelZoom: true,
};
const D: FrameData = {
  kind: 'series',
  series: [
    {
      key: '00000000000000a1',
      labels: {},
      timestamps: new Float64Array([1, 2]),
      values: new Float64Array([3, 4]),
    },
  ],
};
const W = { fromMs: 1, toMs: 2 };
const INIT: FrameInit = { timeZone: 'UTC', keyTarget: null, id: 'f1' };

interface Backend extends WasmBackend {
  readonly inner: FakeEngine;
  readonly fails: ((reason: string) => void)[];
}

/** A T1 backend whose frames are fake frames (the offscreen canvas is recorded, not drawn). */
function backend(): Backend {
  const inner = fakeEngine();
  const fails: ((reason: string) => void)[] = [];
  return {
    tier: 't1',
    inner,
    fails,
    createFrame(canvas: OffscreenCanvas, init: FrameInit, onFail): EngineFrame {
      fails.push(onFail);
      return inner.createFrame(canvas as unknown as HTMLCanvasElement, init) as FakeFrame;
    },
  };
}

let transfers = 0;
beforeEach(() => {
  transfers = 0;
  Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
    configurable: true,
    value(this: HTMLCanvasElement) {
      transfers += 1;
      return { width: 0, height: 0 } as unknown as OffscreenCanvas;
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen');
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const methods = (f: FakeFrame): string[] => f.calls.map((c) => c.method);

describe('RoutingEngine (D-ROUTE)', () => {
  it('#649: start() boots once, before any frame; the first frame reuses that boot', async () => {
    const b = backend();
    const load = vi.fn(() => Promise.resolve<WasmBackend>(b));
    const e = new RoutingEngine(load, fakeEngine());
    e.start();
    e.start();
    expect(load).toHaveBeenCalledTimes(1);
    await flush();
    expect(e.bootSettled()).toBe(true);
    expect(e.bootedNow()).toBe(b);
    // The first chart binds to the booted engine at once: no second load.
    const f = e.createFrame(document.createElement('canvas'), INIT);
    f.setSpec(LINE_A);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(b.inner.frames).toHaveLength(1);
  });

  it('#649: start() after the first frame does not boot again; a failed early boot still falls back', async () => {
    const load = vi.fn(() => Promise.reject<WasmBackend>(new Error('webgpu: no adapter')));
    const c2d = fakeEngine();
    const e = new RoutingEngine(load, c2d);
    e.start();
    await flush();
    expect(e.bootFailed()).not.toBeNull();
    const f = e.createFrame(document.createElement('canvas'), INIT);
    f.setSpec(LINE_A);
    await flush();
    e.start();
    expect(load).toHaveBeenCalledTimes(1);
    expect(c2d.frames).toHaveLength(1);
  });

  it('a line frame binds to the engine after boot and replays the latest state once, in order (C2a2: the window as a camera)', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const canvas = document.createElement('canvas');
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setSpec(LINE_B);
    f.setData(D);
    f.setTimeWindow(W);
    f.setTheme('light');
    f.resize(300, 150, 1);
    expect(b.inner.frames).toHaveLength(0);
    await flush();
    expect(b.inner.frames).toHaveLength(1);
    const inner = b.inner.frames[0];
    if (inner === undefined) throw new Error('not bound');
    // The controller sends the window as the engine camera (plan #68 C2a2 §3.2): on the window,
    // and again on every later layout input; each layout input also clears the hover with an
    // Overlay, flushed before the call (plan #68 C2b §4.1).
    const camera = {
      method: 'setCamera',
      args: [{ view: { lo: 1, hi: 2 }, value: null, band: null }],
    };
    const none = { method: 'setOverlay', args: [{ hover: { kind: 'none' }, box: null }] };
    expect(inner.calls).toEqual([
      none,
      { method: 'setSpec', args: [LINE_B] },
      none,
      { method: 'setData', args: [D, false] },
      camera,
      none,
      camera,
      none,
      { method: 'setTheme', args: ['light'] },
      { method: 'setEvents', args: [[]] },
      { method: 'setSelection', args: [null, { cut: false }] },
      camera,
      none,
      { method: 'resize', args: [300, 150, 1] },
    ]);
    expect(transfers).toBe(1);
    expect(canvas.dataset['engine']).toBe('wasm-webgpu');
    expect(c2d.frames).toHaveLength(0);
    // Events from the bound frame reach the listeners.
    const seen: number[] = [];
    f.on('drawn', (d) => seen.push(d.cssWidth));
    inner.draw();
    expect(seen).toEqual([300]);
  });

  it('a kind swap moves an engine frame to Canvas 2D on a fresh canvas; back to a line rebinds (#69 §3.5)', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    host.append(canvas);
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setData(D);
    f.resize(300, 150, 1);
    await flush();
    const inner = b.inner.frames[0];
    if (inner === undefined) throw new Error('not bound');
    f.setSpec(BARS);
    expect(inner.disposed).toBe(1);
    expect(inner.last('setSpec')).toEqual([LINE_A]);
    const live = host.querySelectorAll('canvas')[1];
    expect(c2d.createCalls.map((c) => c.canvas)).toEqual([live]);
    expect(live?.dataset['engine']).toBe('canvas2d');
    expect(canvas.hasAttribute('data-retired')).toBe(true);
    expect(c2d.frames[0]?.calls.map((c) => c.method)).toEqual([
      'setSpec',
      'setData',
      'setEvents',
      'setSelection',
      'resize',
    ]);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([BARS]);
    expect(host.querySelector('[data-engine-notice]')).toBeNull();
    // Back to a line (#69 Part 1 §3.5): the rebind, on a fresh canvas, with a second transfer.
    f.setSpec(LINE_B);
    await flush();
    expect(c2d.frames[0]?.disposed).toBe(1);
    expect(b.inner.frames).toHaveLength(2);
    expect(b.inner.frames[1]?.last('setSpec')).toEqual([LINE_B]);
    expect(transfers).toBe(2);
    expect(host.querySelectorAll('canvas[data-retired]')).toHaveLength(1);
  });

  it('a non-line frame goes to Canvas 2D at once, on the same canvas', () => {
    const load = vi.fn(() => Promise.resolve(backend()));
    const c2d = fakeEngine();
    const e = new RoutingEngine(load, c2d);
    const canvas = document.createElement('canvas');
    const f = e.createFrame(canvas, INIT);
    f.setSpec(BARS);
    expect(c2d.createCalls.map((c) => c.canvas)).toEqual([canvas]);
    expect(c2d.frames[0] === undefined ? [] : methods(c2d.frames[0])).toContain('setSpec');
    expect(transfers).toBe(0);
    expect(canvas.dataset['engine']).toBe('canvas2d');
  });

  it('a failed load sends this and later frames to Canvas 2D without loading again', async () => {
    const load = vi.fn(() => Promise.reject(new Error('no engine')));
    const c2d = fakeEngine();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const e = new RoutingEngine(load, c2d);
    const f1 = e.createFrame(document.createElement('canvas'), INIT);
    f1.setSpec(LINE_A);
    f1.setData(D);
    await flush();
    expect(c2d.frames).toHaveLength(1);
    expect(c2d.frames[0]?.last('setData')).toEqual([D]);
    const f2 = e.createFrame(document.createElement('canvas'), INIT);
    f2.setSpec(LINE_B);
    await flush();
    expect(c2d.frames).toHaveLength(2);
    expect(load).toHaveBeenCalledTimes(1);
    expect(transfers).toBe(0);
    // #611: a reason outside the allowlist is logged as `error`, never its text.
    expect(info.mock.calls).toEqual([['pulsus engine: failed: error']]);
    info.mockRestore();
  });

  it('a frame that leaves line while the engine boots binds Canvas 2D (review r1 #1)', async () => {
    const b = backend();
    const c2d = fakeEngine();
    let resolve: (x: WasmBackend) => void = () => undefined;
    const e = new RoutingEngine(
      () =>
        new Promise<WasmBackend>((r) => {
          resolve = r;
        }),
      c2d,
    );
    const canvas = document.createElement('canvas');
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setData(D);
    f.setSpec(BARS);
    resolve(b);
    await flush();
    expect(b.inner.createCalls).toHaveLength(0);
    expect(transfers).toBe(0);
    expect(c2d.createCalls.map((c) => c.canvas)).toEqual([canvas]);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([BARS]);
    expect(c2d.frames[0]?.last('setData')).toEqual([D]);
    expect(canvas.dataset['engine']).toBe('canvas2d');
  });

  it('a frame disposed before the bind calls nothing', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const f = e.createFrame(document.createElement('canvas'), INIT);
    f.setSpec(LINE_A);
    f.dispose();
    await flush();
    expect(b.inner.createCalls).toHaveLength(0);
    expect(c2d.createCalls).toHaveLength(0);
    expect(transfers).toBe(0);
  });

  it('mark and pick of a Canvas 2D bar chart reach the listeners (plan #68 C2a1 §2)', () => {
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(backend()), c2d);
    const f = e.createFrame(document.createElement('canvas'), INIT);
    const marks: unknown[] = [];
    const picks: unknown[] = [];
    f.on('mark', (m) => marks.push(m));
    f.on('pick', (p) => picks.push(p));
    f.setSpec(BARS);
    const inner = c2d.frames[0];
    if (inner === undefined) throw new Error('not bound');
    const mark = {
      source: 'pointer',
      key: 'k1',
      index: 0,
      xCss: 10,
      yCss: 20,
      rows: [],
    } as FrameEvents['mark'];
    const pick = { keys: ['k1'], gesture: 'click' } as unknown as FrameEvents['pick'];
    inner.emit('mark', mark);
    inner.emit('mark', null);
    inner.emit('pick', pick);
    expect(marks).toEqual([mark, null]);
    expect(picks).toEqual([pick]);
  });

  it('routing: unbinding a frame with a shown hover clears it once (plan #68 C2b §4.4)', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    host.append(canvas);
    const f = e.createFrame(canvas, INIT);
    const hovers: FrameEvents['hover'][] = [];
    f.on('hover', (h) => hovers.push(h));
    f.setSpec(LINE_A);
    f.setData(D);
    f.resize(300, 150, 1);
    await flush();
    const inner = b.inner.frames[0];
    if (inner === undefined) throw new Error('not bound');
    const h: FrameEvents['hover'] = {
      source: 'pointer',
      tMs: 1,
      xCss: 10,
      yCss: 20,
      rows: [{ key: '00000000000000a1', name: '{}', colourIndex: 1, value: 3 }],
    };
    inner.emit('hover', h);
    expect(hovers).toEqual([h]);
    // The kind swap: the engine frame goes, its hover with it.
    f.setSpec(BARS);
    expect(hovers).toEqual([h, null]);
    // #69 Part 1 §3.5: the rebind to the engine clears the hover once too.
    f.setSpec(LINE_B);
    await flush();
    expect(hovers).toEqual([h, null, null]);
    // No hover shown: nothing on dispose.
    f.dispose();
    expect(hovers).toEqual([h, null, null]);
  });

  it('geomap: setFocusMark and cameraKey forwarded, the focus mark replayed on a rebind, the geo events forwarded (ADR-0027 §7)', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    host.append(canvas);
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setData(D);
    await flush();
    expect(b.inner.frames).toHaveLength(1);
    // A line frame: both are no-ops there, and the focus mark is kept for a rebind.
    f.setFocusMark('a');
    // The kind swap: the geomap goes to Canvas 2D, which gets the focus mark.
    f.setSpec(GEO);
    const inner = c2d.frames[0];
    if (inner === undefined) throw new Error('not bound');
    expect(inner.last('setFocusMark')).toEqual(['a']);
    f.cameraKey('in');
    f.setFocusMark(null);
    expect(
      inner.calls.filter((c) => c.method === 'cameraKey' || c.method === 'setFocusMark'),
    ).toEqual([
      { method: 'setFocusMark', args: ['a'] },
      { method: 'cameraKey', args: ['in'] },
      { method: 'setFocusMark', args: [null] },
    ]);
    const seen: unknown[] = [];
    f.on('geoCommit', (x) => seen.push(['commit', x]));
    f.on('geoBrush', (x) => seen.push(['brush', x]));
    f.on('geoMarks', (x) => seen.push(['marks', x]));
    const commit: FrameEvents['geoCommit'] = {
      view: { lat: 1, lon: 2, zoom: 3 },
      bounds: { west: -10, south: -5, east: 10, north: 5 },
      gesture: 'keys',
    };
    const brush: FrameEvents['geoBrush'] = { keys: ['k01'] };
    const marks: FrameEvents['geoMarks'] = {
      level: 2,
      marks: [{ id: 'k01', kind: 'marker', keys: ['k01'], inView: true }],
    };
    inner.emit('geoCommit', commit);
    inner.emit('geoBrush', brush);
    inner.emit('geoMarks', marks);
    expect(seen).toEqual([
      ['commit', commit],
      ['brush', brush],
      ['marks', marks],
    ]);
  });

  it('geomap: a frame with no focus mark replays none', () => {
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(backend()), c2d);
    const f = e.createFrame(document.createElement('canvas'), INIT);
    f.setSpec(GEO);
    expect(c2d.frames[0] === undefined ? [] : methods(c2d.frames[0])).toEqual([
      'setSpec',
      'setEvents',
      'setSelection',
    ]);
  });
});

const HEAT: VisSpec = {
  kind: 'heatmap',
  title: 'H',
  unit: { kind: 'none' },
  countUnit: { kind: 'none' },
};
const SEL = { keys: ['00000000000000a1'], fromMs: null, toMs: null };
/** The replay calls of §3.5, in the order an engine frame must see them. */
const REPLAY = ['setSpec', 'setData', 'setTheme', 'setEvents', 'setSelection', 'resize'];
const replayOrder = (f: FakeFrame): string[] => {
  const seen: string[] = [];
  for (const m of methods(f)) if (REPLAY.includes(m) && !seen.includes(m)) seen.push(m);
  return seen;
};
const retired = (root: Element): number => root.querySelectorAll('canvas[data-retired]').length;

/** A frame in a fresh host element with ChartFrame's class, role and label. */
function host(): { root: HTMLElement; canvas: HTMLCanvasElement } {
  const root = document.createElement('div');
  document.body.append(root);
  const canvas = document.createElement('canvas');
  canvas.className = 'chart';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'A chart');
  root.append(canvas);
  return { root, canvas };
}

/** A load promise the test settles. */
function pending(): {
  load: () => Promise<WasmBackend>;
  resolve: (b: WasmBackend) => void;
  reject: (e: Error) => void;
} {
  let resolve: (b: WasmBackend) => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  const p = new Promise<WasmBackend>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { load: () => p, resolve, reject };
}

describe('unit:route-rebind (#69 Part 1 §3.5)', () => {
  afterEach(() => {
    document.body.replaceChildren();
    window.history.replaceState({}, '', '/');
  });

  it('(a) booted: heatmap → line rebinds to the engine on a fresh canvas, replayed, no notice', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const { root, canvas } = host();
    const f = e.createFrame(canvas, INIT);
    const hovers: unknown[] = [];
    f.on('hover', (h) => hovers.push(h));
    f.setSpec(HEAT);
    f.setData(D);
    f.setTimeWindow(W);
    f.setTheme('dark');
    f.setSelection(SEL);
    f.resize(300, 150, 1);
    await flush();
    expect(c2d.frames).toHaveLength(1);
    f.setSpec(LINE_A);
    expect(c2d.frames[0]?.disposed).toBe(1);
    expect(b.inner.frames).toHaveLength(1);
    const inner = b.inner.frames[0];
    if (inner === undefined) throw new Error('not rebound');
    expect(replayOrder(inner)).toEqual(REPLAY);
    expect(inner.last('setSpec')).toEqual([LINE_A]);
    expect(transfers).toBe(1);
    expect(hovers).toEqual([null]);
    expect(retired(root)).toBeLessThanOrEqual(1);
    const live = root.querySelector('canvas:not([data-retired])');
    expect(live).not.toBe(canvas);
    expect(live?.className).toBe('chart');
    expect(live?.getAttribute('role')).toBe('img');
    expect(live?.getAttribute('aria-label')).toBe('A chart');
    expect(root.querySelector('[data-engine-notice]')).toBeNull();
    const drawn: number[] = [];
    f.on('drawn', (d) => drawn.push(d.cssWidth));
    inner.draw();
    expect(drawn).toEqual([300]);
  });

  it('(b) line → geomap → line comes back to the engine, at most one retired canvas', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const { root, canvas } = host();
    const f = e.createFrame(canvas, INIT);
    const hovers: unknown[] = [];
    f.on('hover', (h) => hovers.push(h));
    f.setSpec(LINE_A);
    f.setData(D);
    f.resize(300, 150, 1);
    await flush();
    expect(b.inner.frames).toHaveLength(1);
    f.setSpec(GEO);
    expect(c2d.frames).toHaveLength(1);
    f.setSpec(LINE_B);
    expect(b.inner.frames).toHaveLength(2);
    expect(c2d.frames[0]?.disposed).toBe(1);
    const again = b.inner.frames[1];
    if (again === undefined) throw new Error('not rebound');
    expect(replayOrder(again)).toEqual([
      'setSpec',
      'setData',
      'setEvents',
      'setSelection',
      'resize',
    ]);
    expect(retired(root)).toBeLessThanOrEqual(1);
    expect(root.querySelectorAll('canvas:not([data-retired])')).toHaveLength(1);
    // One hover: null per swap (two swaps).
    expect(hovers).toEqual([null, null]);
    expect(root.querySelector('[data-engine-notice]')).toBeNull();
  });

  it('(b2) line → bars with bars on the engine keeps the canvas and posts the spec', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d, {
      kinds: new Set(['line', 'bars']),
    });
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    await flush();
    f.setSpec(BARS);
    expect(b.inner.frames).toHaveLength(1);
    expect(c2d.frames).toHaveLength(0);
    expect(b.inner.frames[0]?.last('setSpec')).toEqual([BARS]);
    expect(transfers).toBe(1);
  });

  it('(c) with ?engine=canvas2d a heatmap → line frame stays on Canvas 2D', async () => {
    window.history.replaceState({}, '', '/?engine=canvas2d');
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(HEAT);
    await flush();
    f.setSpec(LINE_A);
    await flush();
    expect(b.inner.frames).toHaveLength(0);
    expect(c2d.frames).toHaveLength(1);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([LINE_A]);
  });

  it('(d) a frame that failed never rebinds', async () => {
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(() => Promise.resolve(b), c2d);
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    await flush();
    b.fails[0]?.('surface');
    expect(c2d.frames).toHaveLength(1);
    f.setSpec(HEAT);
    f.setSpec(LINE_B);
    await flush();
    expect(b.inner.frames).toHaveLength(1);
    expect(c2d.frames).toHaveLength(1);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([LINE_B]);
  });
});

describe('unit:route-boot-race (#69 Part 1 §3.5)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('(e) heatmap with state, then line while booting: rebinds at boot, replayed in order', async () => {
    const p = pending();
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(p.load, c2d);
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    const hovers: unknown[] = [];
    f.on('hover', (h) => hovers.push(h));
    f.setSpec(HEAT);
    f.setData(D);
    f.setTimeWindow(W);
    f.setSelection(SEL);
    f.resize(320, 160, 2);
    f.setSpec(LINE_A);
    await flush();
    expect(c2d.frames).toHaveLength(1);
    expect(b.inner.frames).toHaveLength(0);
    p.resolve(b);
    await flush();
    expect(transfers).toBe(1);
    expect(c2d.frames[0]?.disposed).toBe(1);
    const inner = b.inner.frames[0];
    if (inner === undefined) throw new Error('not rebound at boot');
    expect(replayOrder(inner)).toEqual([
      'setSpec',
      'setData',
      'setEvents',
      'setSelection',
      'resize',
    ]);
    expect(inner.last('setSpec')).toEqual([LINE_A]);
    expect(hovers).toEqual([null]);
    const drawn: number[] = [];
    f.on('drawn', (d) => drawn.push(d.cssWidth));
    inner.draw();
    expect(drawn).toEqual([320]);
  });

  it('(i) a boot slower than the wait: Canvas 2D meanwhile, then the engine at boot, replayed', async () => {
    vi.useFakeTimers();
    try {
      const p = pending();
      const b = backend();
      const c2d = fakeEngine();
      const e = new RoutingEngine(p.load, c2d, { bootWaitMs: 1_000 });
      const { canvas } = host();
      const f = e.createFrame(canvas, INIT);
      f.setSpec(LINE_A);
      f.setData(D);
      f.setTimeWindow(W);
      f.resize(320, 160, 2);
      await vi.advanceTimersByTimeAsync(999);
      // Still Loading: nothing bound before the wait ends.
      expect(c2d.frames).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      // Past the wait: drawn on Canvas 2D on the same canvas, with the state so far.
      expect(c2d.frames).toHaveLength(1);
      expect(canvas.dataset['engine']).toBe('canvas2d');
      expect(c2d.frames[0]?.last('setSpec')).toEqual([LINE_A]);
      expect(b.inner.frames).toHaveLength(0);
      p.resolve(b);
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      // The boot completes: the engine on a fresh canvas, the state replayed; Canvas 2D disposed.
      expect(transfers).toBe(1);
      expect(c2d.frames[0]?.disposed).toBe(1);
      const inner = b.inner.frames[0];
      if (inner === undefined) throw new Error('not rebound at boot');
      expect(replayOrder(inner)).toEqual([
        'setSpec',
        'setData',
        'setEvents',
        'setSelection',
        'resize',
      ]);
      expect(inner.last('setSpec')).toEqual([LINE_A]);
      f.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('(j) a boot within the wait binds the engine directly, Canvas 2D never made', async () => {
    vi.useFakeTimers();
    try {
      const p = pending();
      const b = backend();
      const c2d = fakeEngine();
      const e = new RoutingEngine(p.load, c2d, { bootWaitMs: 1_000 });
      const { canvas } = host();
      const f = e.createFrame(canvas, INIT);
      f.setSpec(LINE_A);
      await vi.advanceTimersByTimeAsync(500);
      p.resolve(b);
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(c2d.frames).toHaveLength(0);
      expect(b.inner.frames).toHaveLength(1);
      f.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('(f) line → heatmap → line → heatmap while booting stays on Canvas 2D', async () => {
    const p = pending();
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(p.load, c2d);
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setSpec(HEAT);
    expect(c2d.frames).toHaveLength(1);
    f.setSpec(LINE_B);
    f.setSpec(HEAT);
    p.resolve(b);
    await flush();
    expect(b.inner.frames).toHaveLength(0);
    expect(transfers).toBe(0);
    expect(c2d.frames).toHaveLength(1);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([HEAT]);
  });

  it('(g) disposed before boot: nothing is created or posted', async () => {
    const p = pending();
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(p.load, c2d);
    const { root, canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(HEAT);
    f.setSpec(LINE_A);
    f.dispose();
    const calls = c2d.frames[0]?.calls.length ?? 0;
    p.resolve(b);
    await flush();
    expect(b.inner.frames).toHaveLength(0);
    expect(transfers).toBe(0);
    expect(c2d.frames[0]?.calls.length ?? 0).toBe(calls);
    expect(root.querySelectorAll('canvas')).toHaveLength(1);
  });

  it('(h) a failed boot keeps Canvas 2D and marks the session', async () => {
    const { markOnFailure, sessionFailed, clearSessionFailed } = await import('./failFlag');
    clearSessionFailed();
    const p = pending();
    const c2d = fakeEngine();
    const e = new RoutingEngine(markOnFailure(p.load), c2d);
    const { canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(HEAT);
    f.setSpec(LINE_A);
    p.reject(new Error('status 4'));
    await flush();
    expect(c2d.frames).toHaveLength(1);
    expect(c2d.frames[0]?.last('setSpec')).toEqual([LINE_A]);
    expect(sessionFailed()).toBe(true);
    clearSessionFailed();
  });
});

describe('unit:route-engine-reason (slow boot over a slow network)', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  const reason = (root: HTMLElement): string | null => root.getAttribute('data-engine-reason');

  it('boot-pending on Canvas 2D past the wait; every line frame on the engine at boot, reason cleared, logged once', async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const p = pending();
      const b = backend();
      const c2d = fakeEngine();
      const e = new RoutingEngine(p.load, c2d, { bootWaitMs: 1_000 });
      const frames = [host(), host(), host()].map(({ root, canvas }) => {
        const f = e.createFrame(canvas, INIT);
        f.setSpec(LINE_A);
        f.setData(D);
        return { root, f };
      });
      await vi.advanceTimersByTimeAsync(1_000);
      for (const { root } of frames) {
        expect(root.querySelector('canvas:not([data-retired])')?.getAttribute('data-engine')).toBe(
          'canvas2d',
        );
        expect(reason(root)).toBe('boot-pending');
      }
      // The boot completes long after the wait (a slow network).
      await vi.advanceTimersByTimeAsync(20_000);
      p.resolve(b);
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(b.inner.frames).toHaveLength(3);
      for (const { root } of frames) {
        expect(root.querySelector('canvas:not([data-retired])')?.getAttribute('data-engine')).toBe(
          'wasm-webgpu',
        );
        expect(reason(root)).toBeNull();
      }
      expect(info.mock.calls).toEqual([['pulsus engine: ready on wasm-webgpu']]);
      for (const { f } of frames) f.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed boot names its reason on every frame and logs it once', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = pending();
    const c2d = fakeEngine();
    const e = new RoutingEngine(p.load, c2d);
    const a = host();
    const z = host();
    e.createFrame(a.canvas, INIT).setSpec(LINE_A);
    e.createFrame(z.canvas, INIT).setSpec(LINE_B);
    p.reject(new Error('engine status timeout'));
    await flush();
    expect(reason(a.root)).toBe('boot-failed:engine status timeout');
    expect(reason(z.root)).toBe('boot-failed:engine status timeout');
    expect(info.mock.calls).toEqual([['pulsus engine: failed: engine status timeout']]);
  });

  it('a kind the engine does not draw is unsupported-kind; back to line clears it at boot', async () => {
    const p = pending();
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(p.load, c2d);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { root, canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(HEAT);
    expect(reason(root)).toBe('unsupported-kind');
    f.setSpec(LINE_A);
    expect(reason(root)).toBe('boot-pending');
    p.resolve(b);
    await flush();
    expect(reason(root)).toBeNull();
  });
});

describe('unit:route-engine-retry (a failure earlier in the session)', () => {
  afterEach(async () => {
    const { clearSessionFailed } = await import('./failFlag');
    clearSessionFailed();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  const reason = (root: HTMLElement): string | null => root.getAttribute('data-engine-reason');
  const live = (root: HTMLElement): string | null | undefined =>
    root.querySelector('canvas:not([data-retired])')?.getAttribute('data-engine');

  it('draws on Canvas 2D at once, `retrying:<n>:<reason>`, then moves to the engine when the retry boots', async () => {
    const { asRetry, bootPolicy, markOnFailure } = await import('./failFlag');
    sessionStorage.setItem('pulsus-dash.engine-failed', '1');
    sessionStorage.setItem('pulsus-dash.engine-failed-reason', 'engine status timeout');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const policy = bootPolicy();
    const p = pending();
    const b = backend();
    const c2d = fakeEngine();
    const e = new RoutingEngine(markOnFailure(asRetry(policy, p.load)), c2d, {
      retrying: 'retrying:1:engine status timeout',
    });
    const { root, canvas } = host();
    const f = e.createFrame(canvas, INIT);
    f.setSpec(LINE_A);
    f.setData(D);
    await flush();
    await new Promise((r) => setTimeout(r, 0));
    expect(live(root)).toBe('canvas2d');
    expect(reason(root)).toBe('retrying:1:engine status timeout');
    p.resolve(b);
    await flush();
    await flush();
    expect(live(root)).toBe('wasm-webgpu');
    expect(reason(root)).toBeNull();
    expect(sessionStorage.getItem('pulsus-dash.engine-failed')).toBeNull();
    f.dispose();
  });

  it('a retry that fails stays on Canvas 2D with its reason, and the count goes up', async () => {
    const { asRetry, bootPolicy, markOnFailure } = await import('./failFlag');
    sessionStorage.setItem('pulsus-dash.engine-failed', '2');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const p = pending();
    const c2d = fakeEngine();
    const e = new RoutingEngine(markOnFailure(asRetry(bootPolicy(), p.load)), c2d, {
      retrying: 'retrying:2:earlier',
    });
    const { root, canvas } = host();
    e.createFrame(canvas, INIT).setSpec(LINE_A);
    p.reject(new Error('engine status timeout'));
    await flush();
    await flush();
    expect(live(root)).toBe('canvas2d');
    expect(reason(root)).toBe('boot-failed:engine status timeout');
    expect(sessionStorage.getItem('pulsus-dash.engine-failed')).toBe('3');
  });
});

describe('scenes of boxes (ADR-0100)', () => {
  it('the booted engine makes them, on the canvas itself', async () => {
    const b = backend();
    const e = new RoutingEngine(() => Promise.resolve(b), fakeEngine());
    const got = await e.boxes();
    if (typeof got === 'string') throw new Error(got);
    expect(got.name).toBe('wasm-webgpu');
    const onFail = vi.fn();
    got.createBoxes(document.createElement('canvas'), 's1', onFail);
    expect(transfers).toBe(1);
    expect(b.inner.createCalls[0]?.init).toEqual({ timeZone: 'UTC', keyTarget: null, id: 's1' });
    b.fails[0]?.('restart');
    expect(onFail).toHaveBeenCalledWith('restart');
    expect(e.isDead()).toBe(false);
    b.fails[0]?.('trap');
    expect(e.isDead()).toBe(true);
    await expect(e.boxes()).resolves.toBe('engine');
  });

  it('a failed boot is told as its category', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const e = new RoutingEngine(() => Promise.reject(new Error('a path /x')), fakeEngine());
    await expect(e.boxes()).resolves.toBe('error');
  });
});
