/**
 * The main-thread side of an engine frame (plan #68 C1 §3.5; C2a1 §4.4; ADR-0019, D-PROTO): spec,
 * data, theme and dispose are messages; the camera and the size go through the input ring, held
 * until the worker reports the frame `created`; `drawn` is reported only for the latest `resize()`
 * call, with the caller's values, once no Resize is held or unpublished.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventMarker, FrameData, VisSpec } from '../api';
import { mapScene } from '../../dev/boxScenes';
import { CB, memory, RingView } from '../../test/ringView';
import {
  WasmFrame,
  type CameraState,
  type EngineFrame,
  type FrameRing,
  type OverlayState,
  type StageModel,
} from './frame';
import { collected, refOf, refStats, register, setReleaser, type ChunkRef } from './chunkRefs';
import type { MainToRender, StageWire } from './protocol';
import { InputRing } from './ring';

const S: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };
const T = new Float64Array([1, 2]);
const V = new Float64Array([3, 4]);
const SERIES: FrameData = {
  kind: 'series',
  series: [{ key: '00000000000000aa', labels: { job: 'api' }, timestamps: T, values: V }],
};
const HEAT: FrameData = {
  kind: 'heatmap',
  heatmap: {
    timestamps: new Float64Array([1]),
    bounds: new Float64Array([1]),
    counts: new Float64Array([1]),
  },
};
const RESIZE = 0x20;
const CAMERA = 0x23;
const OVERLAY = 0x24;
const SELECT = 0x25;
const CODES = { camera: CAMERA, resize: RESIZE, overlay: OVERLAY, select: SELECT } as const;

function port() {
  const sent: { msg: MainToRender; transfer: Transferable[] }[] = [];
  return {
    sent,
    postMessage(msg: MainToRender, transfer: Transferable[] = []): void {
      sent.push({ msg, transfer });
    },
  };
}

type Arg = CameraState | OverlayState | readonly number[];
type Kind = 'camera' | 'resize' | 'overlay' | 'select';

/** A ring that publishes at once unless `full`; unpublished records coalesce per kind. */
class FakeRing implements FrameRing {
  view(): void {
    // #69 Part 1: View records are not part of these cases.
  }
  full = false;
  readonly published: { kind: Kind; frame: number; seq: number; arg: Arg }[] = [];
  readonly dropped: number[] = [];
  private readonly pending = new Map<string, { kind: Kind; frame: number; arg: Arg }>();
  private readonly seqs = new Map<number, number>();
  private readonly cbs = new Map<number, (kind: number, seq: number) => void>();

  camera(frame: number, c: CameraState): void {
    this.put('camera', frame, c);
  }
  resize(frame: number, w: number, h: number, dpr: number): void {
    this.put('resize', frame, [w, h, dpr]);
  }
  overlay(frame: number, o: OverlayState): void {
    this.put('overlay', frame, o);
  }
  select(frame: number, x: number, y: number): void {
    this.put('select', frame, [x, y]);
  }
  onPublish(frame: number, cb: (kind: number, seq: number) => void): void {
    this.cbs.set(frame, cb);
  }
  unpublished(frame: number): number {
    return [...this.pending.values()].filter((p) => p.frame === frame).length;
  }
  drop(frame: number): void {
    for (const [k, p] of this.pending) if (p.frame === frame) this.pending.delete(k);
    this.dropped.push(frame);
  }
  release(): void {
    this.full = false;
    for (const [k, p] of [...this.pending]) {
      this.pending.delete(k);
      this.publish(p.kind, p.frame, p.arg);
    }
  }
  private n = 0;
  private put(kind: Kind, frame: number, arg: Arg): void {
    // Select is discrete: never coalesced (plan #68 C2b §3.1).
    const k = `${kind}:${String(frame)}${kind === 'select' ? `:${String(this.n++)}` : ''}`;
    if (this.full) {
      this.pending.delete(k);
      this.pending.set(k, { kind, frame, arg });
      return;
    }
    this.publish(kind, frame, arg);
  }
  private publish(kind: Kind, frame: number, arg: Arg): void {
    const seq = (this.seqs.get(frame) ?? 0) + 1;
    this.seqs.set(frame, seq);
    this.published.push({ kind, frame, seq, arg });
    this.cbs.get(frame)?.(CODES[kind], seq);
  }
}

const drawn = (o: {
  w: number;
  h?: number;
  dpr?: number;
  seq: number;
  rseq: number;
  at?: number;
}) =>
  ({
    t: 'drawn',
    id: 1,
    ev: { cssWidth: o.w, cssHeight: o.h ?? 150, dpr: o.dpr ?? 1 },
    startMs: o.at ?? 5,
    endMs: (o.at ?? 5) + 2,
    series: 1,
    seq: o.seq,
    rseq: o.rseq,
  }) as const;

function frame(id = 1) {
  const p = port();
  const onFail = vi.fn();
  const canvas = { width: 0, height: 0 } as unknown as OffscreenCanvas;
  const f = new WasmFrame(p, id, canvas, { timeZone: 'UTC', keyTarget: null, id: 'f1' }, onFail);
  const got = vi.fn();
  f.on('drawn', got);
  return { f, p, onFail, canvas, got };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WasmFrame (ADR-0019, D-PROTO)', () => {
  it('posts spec, data, theme and dispose; holds the camera and size until created', () => {
    const { f, p, onFail, canvas, got } = frame();
    const ring = new FakeRing();
    const measure = vi.spyOn(performance, 'measure');
    f.setSpec(S);
    f.setData(SERIES);
    f.setCamera({ view: { lo: 0, hi: 10 }, value: null, band: null });
    f.setTheme('dark');
    // Through the seam's signatures: the events go as their times (plan #68 C2c1); the selection
    // as its keys and interval (C2c2), the first call always.
    const seam: EngineFrame = f;
    seam.setEvents([]);
    seam.setSelection(null);
    f.resize(300, 150, 2);
    expect(ring.published).toEqual([]);
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got).not.toHaveBeenCalled();
    f.created(ring);
    expect(ring.published).toEqual([
      {
        kind: 'camera',
        frame: 1,
        seq: 1,
        arg: { view: { lo: 0, hi: 10 }, value: null, band: null },
      },
      { kind: 'resize', frame: 1, seq: 2, arg: [300, 150, 2] },
    ]);
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    f.setData(HEAT);
    f.dispose();
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2, at: 9 }));
    f.handle({ t: 'failed', id: 1, reason: 'readback' });
    f.setSpec(S);
    f.resize(10, 10, 1);
    expect(ring.dropped).toEqual([1]);
    expect(ring.published).toHaveLength(2);
    expect(p.sent.map((s) => s.msg)).toEqual([
      { t: 'create', id: 1, canvas, frameId: 'f1' },
      { t: 'spec', id: 1, json: JSON.stringify(S) },
      {
        t: 'data',
        id: 1,
        series: [{ key: '00000000000000aa', names: ['job'], values: ['api'], t: T, v: V }],
      },
      { t: 'theme', id: 1, theme: 0 },
      { t: 'events', id: 1, atMs: new Float64Array([]) },
      { t: 'selection', id: 1, keys: [], fromMs: null, toMs: null, cut: false },
      { t: 'data', id: 1, series: null },
      { t: 'dispose', id: 1 },
    ]);
    // Only the canvas is transferred; the data arrays stay with the caller (cloned).
    expect(p.sent[0]?.transfer).toEqual([canvas]);
    expect(p.sent.slice(1).every((s) => s.transfer.length === 0)).toBe(true);
    expect(got.mock.calls).toEqual([[{ cssWidth: 300, cssHeight: 150, dpr: 2 }]]);
    const m = measure.mock.calls.filter((c) => c[0] === 'chart-draw');
    expect(m.map((c) => c[1])).toEqual([
      { start: 5, end: 7, detail: { kind: 'line', series: 1, frame: 'f1' } },
    ]);
    expect(onFail).not.toHaveBeenCalled();
  });

  it('present mark: one chart-present mark per drawn, with the frame id; none without (plan #68 C2d1 §1)', () => {
    const { f, got } = frame();
    const ring = new FakeRing();
    const mark = vi.spyOn(performance, 'mark');
    const presents = () => mark.mock.calls.filter((c) => c[0] === 'chart-present');
    f.created(ring);
    f.resize(300, 150, 1);
    f.resize(300, 150, 2);
    // A presentation of an older Resize: no drawn, no mark.
    f.handle(drawn({ w: 300, dpr: 1, seq: 1, rseq: 1 }));
    expect(got).not.toHaveBeenCalled();
    expect(presents()).toHaveLength(0);
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got).toHaveBeenCalledTimes(1);
    expect(presents().map((c) => c[1])).toEqual([{ detail: { frame: 'f1' } }]);
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got).toHaveBeenCalledTimes(2);
    expect(presents()).toHaveLength(2);
    // A zero size and a disposed frame emit no drawn, so no mark.
    f.resize(0, 150, 1);
    f.handle(drawn({ w: 0, seq: 3, rseq: 3 }));
    f.dispose();
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got).toHaveBeenCalledTimes(2);
    expect(presents()).toHaveLength(2);
  });

  it('reports drawn only for the latest resize, with the caller’s values', () => {
    const { f, got } = frame();
    const ring = new FakeRing();
    f.created(ring);
    f.resize(300, 150, 1);
    f.resize(300, 150, 2);
    f.handle(drawn({ w: 300, dpr: 1, seq: 1, rseq: 1 }));
    expect(got).not.toHaveBeenCalled();
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got.mock.calls).toEqual([[{ cssWidth: 300, cssHeight: 150, dpr: 2 }]]);
    f.resize(300.3, 150, 1);
    f.handle(drawn({ w: Math.fround(300.3), seq: 3, rseq: 3 }));
    expect(got.mock.calls[1]).toEqual([{ cssWidth: 300.3, cssHeight: 150, dpr: 1 }]);
    // The camera is the controller's (plan #68 C2a2): the frame sends what it is given.
    f.setCamera({ view: { lo: 1, hi: 2 }, value: null, band: 40 });
    expect(ring.published.at(-1)?.arg).toEqual({ view: { lo: 1, hi: 2 }, value: null, band: 40 });
  });

  it('a resize waiting in a full ring blocks every drawn until it is published', () => {
    const { f, got } = frame();
    const ring = new FakeRing();
    f.created(ring);
    f.resize(300, 150, 1);
    f.resize(300, 150, 2);
    ring.full = true;
    f.resize(0, 150, 1);
    // The worker presents the last published size: not the latest call, so nothing.
    f.handle(drawn({ w: 300, dpr: 2, seq: 2, rseq: 2 }));
    expect(got).not.toHaveBeenCalled();
    f.resize(300, 150, 2);
    ring.release();
    expect(ring.published.at(-1)).toMatchObject({ kind: 'resize', seq: 3, arg: [300, 150, 2] });
    f.handle(drawn({ w: 300, dpr: 2, seq: 3, rseq: 3 }));
    expect(got.mock.calls).toEqual([[{ cssWidth: 300, cssHeight: 150, dpr: 2 }]]);
  });

  it('a11y and failed reach the frame; drawn is never at size 0', () => {
    const { f, onFail, got } = frame();
    const a11y = vi.fn();
    f.on('a11y', a11y);
    f.created(new FakeRing());
    f.resize(0, 150, 1);
    f.handle(drawn({ w: 0, seq: 1, rseq: 1 }));
    expect(got).not.toHaveBeenCalled();
    const summary = {
      kind: 'line',
      seriesTotal: 1,
      seriesShown: 1,
      fromMs: 0,
      toMs: 10,
      min: 3,
      max: 4,
      last: 4,
      plot: { x: 0, y: 0, width: 300, height: 150 },
      valueAxis: { min: 0, max: 5, manual: false },
      thresholdLabels: [],
      eventLabels: [],
    } as const;
    f.handle({ t: 'a11y', id: 1, ev: summary });
    // ADR-0027 §6: the engine draws no geomap; the frame adds `geo: null`.
    expect(a11y).toHaveBeenCalledWith({ ...summary, geo: null });
    f.handle({ t: 'failed', id: 1, reason: 'surface' });
    expect(onFail).toHaveBeenCalledWith('surface');
  });
});

/** Fills the ring with Resize records of a frame no test frame uses, until one waits. */
function fill(ring: InputRing): void {
  for (let i = 0; i < 2000 && ring.unpublished(99) === 0; i++) ring.resize(99, 10 + i, 10, 1);
  ring.drop(99);
}

describe('WasmFrame stage (plan #68 C2a2 §3.3)', () => {
  const W1: StageWire = {
    plot: { x: 50, y: 8, width: 742, height: 200 },
    domain: { min: 0, max: 30 },
    labelW: 38,
    pickCount: 0,
  };
  const S1: StageModel = {
    plot: W1.plot,
    valueDomain: { min: 0, max: 30 },
    labelW: 38,
    pickCount: 0,
  };

  it('wasm frame stage: the last completed presentation of the latest resize', () => {
    const m = memory();
    const view = new RingView(m);
    const ring = new InputRing(m, CB, () => undefined);
    const { f } = frame();
    const seen: (StageModel | null)[] = [];
    f.onStage((s) => seen.push(s));
    f.created(ring);
    const stage = (rseq: number, st: StageWire | null): void => {
      f.handle({ t: 'stage', id: 1, rseq, stage: st });
    };
    f.resize(800, 240, 1);
    expect(view.decode().map((r) => r.seq)).toEqual([1]);
    expect(f.stage()).toBeNull();
    stage(1, W1);
    expect(f.stage()).toEqual(S1);
    stage(1, null);
    expect(f.stage()).toBeNull();
    stage(1, W1);
    // A drawn without a stage keeps it.
    f.handle(drawn({ w: 800, h: 240, seq: 1, rseq: 1 }));
    expect(f.stage()).toEqual(S1);
    expect(seen).toEqual([S1, null, S1]);

    // (A) A zero size waiting in a full ring: null at once; the valid size replaces it.
    fill(ring);
    f.resize(0, 240, 1);
    expect(f.stage()).toBeNull();
    expect(seen).toEqual([S1, null, S1, null]);
    f.resize(800, 240, 1);
    stage(1, W1);
    expect(f.stage()).toBeNull();
    view.decode();
    ring.flush();
    expect(view.decode().map((r) => [r.frame, r.seq])).toEqual([[1, 2]]);
    stage(1, W1);
    expect(f.stage()).toBeNull();
    stage(2, W1);
    expect(f.stage()).toEqual(S1);
    expect(seen).toEqual([S1, null, S1, null, S1]);

    // (B) A published zero size, then a valid one: only the latest resize's stage counts.
    f.resize(0, 240, 1);
    expect(view.decode().map((r) => r.seq)).toEqual([3]);
    expect(f.stage()).toBeNull();
    f.resize(800, 240, 1);
    expect(view.decode().map((r) => r.seq)).toEqual([4]);
    stage(3, null);
    stage(2, W1);
    expect(f.stage()).toBeNull();
    stage(4, W1);
    expect(f.stage()).toEqual(S1);
    expect(seen).toEqual([S1, null, S1, null, S1, null, S1]);
  });
});

describe('WasmFrame hover and select (plan #68 C2b §4.2)', () => {
  const ROW = { key: '00000000000000a1', name: '{}', colourIndex: 1, value: 9 };
  const H = { source: 'pointer' as const, tMs: 1080, xCss: 300, yCss: 100, rows: [ROW] };
  const P = { hover: { kind: 'pointer' as const, x: 300, y: 100 }, box: null };

  it('wasm frame hover: the pointer run’s hovers; select answered; pickCount read', () => {
    const m = memory();
    const view = new RingView(m);
    const ring = new InputRing(m, CB, () => undefined);
    const { f } = frame();
    const hovers: unknown[] = [];
    const selects: unknown[] = [];
    f.on('hover', (h) => hovers.push(h));
    f.on('select', (s) => selects.push(s));
    // Before `created`: a select is dropped, the latest Overlay held.
    f.select(1, 2);
    f.setOverlay({ hover: { kind: 'key', index: 0 }, box: null });
    f.setOverlay(P);
    f.created(ring);
    const held = view.decode();
    expect(held.map((r) => [r.kind, r.seq])).toEqual([[OVERLAY, 1]]);
    expect(held[0]?.f.slice(0, 2)).toEqual([300, 100]);
    const hover = (oseq: number, ev: typeof H | null): void => {
      f.handle({ t: 'hover', id: 1, oseq, ev });
    };
    hover(1, H);
    expect(hovers).toEqual([H]);
    // The pointer moved on, published as s: s − 1's hover is where it just was, and still shown.
    f.setOverlay({ hover: { kind: 'pointer', x: 310, y: 100 }, box: null });
    expect(view.decode().map((r) => r.seq)).toEqual([2]);
    hover(1, H);
    expect(hovers).toEqual([H, H]);
    hover(2, null);
    expect(hovers).toEqual([H, H, null]);
    // A move waiting in a full ring does not hold back its predecessor's.
    fill(ring);
    f.setOverlay(P);
    hover(2, H);
    expect(hovers).toEqual([H, H, null, H]);
    view.decode();
    ring.flush();
    expect(view.decode().map((r) => [r.kind, r.seq])).toEqual([[OVERLAY, 3]]);
    hover(3, H);
    expect(hovers).toEqual([H, H, null, H, H]);
    // Any later record moves the frame's seq, not its Overlay: the Overlay's hover still counts.
    f.setCamera({ view: { lo: 0, hi: 1 }, value: null, band: null });
    hover(3, null);
    expect(hovers).toEqual([H, H, null, H, H, null]);
    // A select goes to the ring; its answer is forwarded, whatever was published since.
    f.select(12.5, 40);
    const sel = view.decode().filter((r) => r.kind === SELECT);
    expect(sel.map((r) => [r.frame, r.f[0], r.f[1]])).toEqual([[1, 12.5, 40]]);
    const item = { kind: 'point' as const, key: ROW.key, tMs: 1080, value: 9 };
    f.handle({ t: 'select', id: 1, item });
    f.handle({ t: 'select', id: 1, item: null });
    expect(selects).toEqual([
      { source: 'pointer', item },
      { source: 'pointer', item: null },
    ]);
    // The stage's pickCount comes from the wire.
    f.resize(800, 240, 1);
    const rseq = view.decode().at(-1)?.seq ?? 0;
    f.handle({
      t: 'stage',
      id: 1,
      rseq,
      stage: {
        plot: { x: 50, y: 8, width: 742, height: 200 },
        domain: null,
        labelW: 38,
        pickCount: 61,
      },
    });
    expect(f.stage()?.pickCount).toBe(61);
    // The pointer leaves, then comes back: nothing asked before it left counts, waiting or not.
    const n = hovers.length;
    const at = ring.unpublished(1);
    expect(at).toBe(0);
    f.setOverlay({ hover: { kind: 'none' }, box: null });
    const left = view.decode().at(-1)?.seq ?? 0;
    hover(3, H);
    f.setOverlay(P);
    const back = view.decode().at(-1)?.seq ?? 0;
    hover(3, H);
    hover(left, H);
    expect(hovers).toHaveLength(n);
    hover(back, H);
    expect(hovers).toHaveLength(n + 1);
  });
});

describe('WasmFrame hover rows with no value (#407, T27-002)', () => {
  it('a row value the worker sends as null (a NaN in JSON) reaches the listeners as NaN', () => {
    const m = memory();
    const ring = new InputRing(m, CB, () => undefined);
    const { f } = frame();
    const hovers: { rows: { value: number }[] }[] = [];
    f.on('hover', (h) => {
      if (h !== null) hovers.push({ rows: h.rows.map((r) => ({ value: r.value })) });
    });
    f.created(ring);
    f.setOverlay({ hover: { kind: 'pointer', x: 300, y: 100 }, box: null });
    const row = { key: '00000000000000a1', name: '{}', colourIndex: 1, value: null, drawn: 0 };
    const ev = { source: 'pointer', tMs: 1080, xCss: 300, yCss: 100, rows: [row] };
    f.handle({ t: 'hover', id: 1, oseq: 1, ev } as unknown as Parameters<typeof f.handle>[0]);
    expect(hovers).toHaveLength(1);
    expect(hovers[0]?.rows[0]?.value).toBeNaN();
  });
});

// unit:tooltip-options (#583, T27-016): the worker's hover reaches the listeners with its `lane`
// and `nearest` (the H5 hover: a right-axis series first), a no-value row included.
describe("the worker's hover keeps nearest", () => {
  it('tMs, rows, lane and nearest come through unchanged', () => {
    const m = memory();
    const ring = new InputRing(m, CB, () => undefined);
    const { f } = frame();
    const hovers: unknown[] = [];
    f.on('hover', (h) => hovers.push(h));
    f.created(ring);
    f.setOverlay({ hover: { kind: 'pointer', x: 40, y: 150 }, box: null });
    const r = { key: '00000000000000b2', name: 'R', colourIndex: 1, value: 1 };
    const l = { key: '00000000000000a1', name: 'L', colourIndex: 0, value: 100 };
    const ev = {
      source: 'pointer',
      tMs: 1_767_225_630_000,
      xCss: 40,
      yCss: 150,
      rows: [r, l],
      lane: r.key,
      nearest: r.key,
    };
    f.handle({ t: 'hover', id: 1, oseq: 1, ev } as unknown as Parameters<typeof f.handle>[0]);
    expect(hovers).toEqual([ev]);
    const gap = { ...ev, rows: [{ ...r, value: null, drawn: 0 }, l] };
    f.handle({ t: 'hover', id: 1, oseq: 1, ev: gap } as unknown as Parameters<typeof f.handle>[0]);
    expect(hovers[1]).toMatchObject({ tMs: ev.tMs, lane: r.key, nearest: r.key });
  });
});

describe('WasmFrame events (plan #68 C2c1 §3.3)', () => {
  const at = (id: string, atMs: number): EventMarker => ({
    id,
    atMs,
    endMs: null,
    kind: 'deploy',
    title: id,
  });

  it('wasm frame events: each new array posts its times in call order, NaN kept', () => {
    const { f, p } = frame();
    const a = at('a', 20);
    const b = at('b', NaN);
    const e = [a, b];
    f.setEvents(e);
    const events = (): unknown[] => p.sent.map((s) => s.msg).filter((m) => m.t === 'events');
    expect(events()).toEqual([
      expect.objectContaining({ t: 'events', id: 1, atMs: new Float64Array([20, NaN]) }),
    ]);
    const sent = events()[0] as { atMs: Float64Array };
    expect(sent.atMs).toBeInstanceOf(Float64Array);
    expect(Number.isNaN(sent.atMs[1])).toBe(true);
    // The same array again: nothing.
    f.setEvents(e);
    expect(events()).toHaveLength(1);
    // An equal but new array, then none: each is sent.
    f.setEvents([a, b]);
    f.setEvents([]);
    expect(events()).toEqual([
      expect.objectContaining({ t: 'events', id: 1, atMs: new Float64Array([20, NaN]) }),
      expect.objectContaining({ t: 'events', id: 1, atMs: new Float64Array([20, NaN]) }),
      { t: 'events', id: 1, atMs: new Float64Array([]) },
    ]);
    // Nothing after dispose.
    f.dispose();
    f.setEvents([a]);
    expect(events()).toHaveLength(3);
  });
});

describe('WasmFrame selection (plan #68 C2c2 §3.1)', () => {
  it('wasm frame selection: posts keys and interval; an equal copy and a repeated null post nothing', () => {
    const { f, p } = frame();
    const sel = (): unknown[] => p.sent.map((s) => s.msg).filter((m) => m.t === 'selection');
    const k = '00000000000000a1';
    f.setSelection({ keys: [k], fromMs: 1, toMs: 2 });
    expect(sel()).toEqual([{ t: 'selection', id: 1, keys: [k], fromMs: 1, toMs: 2, cut: false }]);
    // An equal copy: nothing.
    f.setSelection({ keys: [k], fromMs: 1, toMs: 2 });
    expect(sel()).toHaveLength(1);
    f.setSelection(null);
    expect(sel()).toEqual([
      { t: 'selection', id: 1, keys: [k], fromMs: 1, toMs: 2, cut: false },
      { t: 'selection', id: 1, keys: [], fromMs: null, toMs: null, cut: false },
    ]);
    f.setSelection(null);
    expect(sel()).toHaveLength(2);
    // Nothing after dispose.
    f.dispose();
    f.setSelection({ keys: [k], fromMs: null, toMs: null });
    expect(sel()).toHaveLength(2);
  });
});

describe('WasmFrame chunk refs (plan #68 D2 §4.2)', () => {
  const series = (k: string) => ({
    key: k,
    labels: { job: 'api' },
    timestamps: new Float64Array([1, 2]),
    values: new Float64Array([3, 4]),
  });
  const valuesOf = (s: readonly ReturnType<typeof series>[]) =>
    s.map((x) => ({ key: x.key, names: ['job'], values: ['api'], t: x.timestamps, v: x.values }));

  afterEach(() => {
    setReleaser(null);
  });

  it('chunk refs: the registered array by reference; a copy, gaps and another epoch by value', () => {
    const A = [series('00000000000000aa'), series('00000000000000bb')];
    register(A, { chunk: 7, epoch: 1 });
    const B = [...A];
    const gaps = [series('00000000000000cc')];
    const p = port();
    const onFail = vi.fn();
    const canvas = { width: 0, height: 0 } as unknown as OffscreenCanvas;
    const f = new WasmFrame(
      p,
      1,
      canvas,
      { timeZone: 'UTC', keyTarget: null, id: 'f1' },
      onFail,
      1,
    );
    const before = refStats.byRef;
    f.setData({ kind: 'series', series: A });
    f.setData({ kind: 'series', series: B });
    f.setData({ kind: 'series', series: gaps });
    expect(refOf(A)).toEqual({ chunk: 7, epoch: 1 });
    expect(refOf(B)).toBeUndefined();
    // The worker lost A's chunk: its values go (A was the last data by reference).
    f.setData({ kind: 'series', series: A });
    f.chunkMissing(7);
    // A chunk-missing of another chunk changes nothing.
    f.chunkMissing(8);
    expect(p.sent.slice(1).map((s) => s.msg)).toEqual([
      { t: 'data-chunk', id: 1, chunk: 7, epoch: 1 },
      { t: 'data', id: 1, series: valuesOf(B) },
      { t: 'data', id: 1, series: valuesOf(gaps) },
      { t: 'data-chunk', id: 1, chunk: 7, epoch: 1 },
      { t: 'data', id: 1, series: valuesOf(A) },
    ]);
    expect(refStats.byRef - before).toBe(2);
    // After a restart (a new worker, epoch 2) A is stale: its values are posted.
    const q = port();
    const g = new WasmFrame(
      q,
      1,
      canvas,
      { timeZone: 'UTC', keyTarget: null, id: 'f1' },
      onFail,
      2,
    );
    g.setData({ kind: 'series', series: A });
    expect(q.sent.slice(1).map((s) => s.msg)).toEqual([{ t: 'data', id: 1, series: valuesOf(A) }]);
  });

  it('chunk refs: a late finaliser releases with the old epoch', () => {
    const released: ChunkRef[] = [];
    setReleaser((r) => released.push(r));
    const A = [series('00000000000000aa')];
    register(A, { chunk: 3, epoch: 1 });
    // A is collected after a restart: its finaliser still names epoch 1 (the new worker ignores it).
    collected({ chunk: 3, epoch: 1 });
    expect(released).toEqual([{ chunk: 3, epoch: 1 }]);
    setReleaser(null);
    collected({ chunk: 4, epoch: 1 });
    expect(released).toHaveLength(1);
  });
});

describe('WasmFrame fit and crossfade (#304 §A.3, ADR-0039)', () => {
  const s = (k: string) => ({
    key: k,
    labels: { job: 'api' },
    timestamps: new Float64Array([1, 2]),
    values: new Float64Array([3, 4]),
  });
  afterEach(() => {
    setReleaser(null);
  });

  it('frame posts fit', () => {
    const A = [s('00000000000000aa')];
    register(A, { chunk: 9, epoch: 1 });
    const p = port();
    const canvas = { width: 0, height: 0 } as unknown as OffscreenCanvas;
    const f = new WasmFrame(p, 1, canvas, { timeZone: 'UTC', keyTarget: null }, vi.fn(), 1);
    f.setData({ kind: 'series', series: A, fit: { fromMs: 1, toMs: 2 } });
    // The same fit again posts nothing; dropping it posts nulls.
    f.setData({ kind: 'series', series: A, fit: { fromMs: 1, toMs: 2 } });
    f.setData({ kind: 'series', series: A });
    expect(p.sent.slice(1).map((m) => m.msg)).toEqual([
      { t: 'fit', id: 1, fromMs: 1, toMs: 2 },
      { t: 'data-chunk', id: 1, chunk: 9, epoch: 1 },
      { t: 'data-chunk', id: 1, chunk: 9, epoch: 1 },
      { t: 'fit', id: 1, fromMs: null, toMs: null },
      { t: 'data-chunk', id: 1, chunk: 9, epoch: 1 },
    ]);
  });

  it('frame posts crossfade', () => {
    const p = port();
    const canvas = { width: 0, height: 0 } as unknown as OffscreenCanvas;
    const f = new WasmFrame(p, 1, canvas, { timeZone: 'UTC', keyTarget: null }, vi.fn(), 0);
    f.setData({
      kind: 'series',
      series: [s('00000000000000cc')],
      transition: 'crossfade',
    });
    const m: MainToRender | undefined = p.sent.at(-1)?.msg;
    expect(m?.t).toBe('data');
    expect(m !== undefined && 'crossfade' in m ? m.crossfade : undefined).toBe(true);
  });
});

describe('WasmFrame emphasis (#535)', () => {
  it('asks for one dot, or every row’s, once each (T27-016)', () => {
    const { f, p } = frame();
    f.setOneDot(false);
    f.setOneDot(true);
    f.setOneDot(true);
    const sent = p.sent.map((s) => s.msg).filter((m) => m.t === 'one-dot');
    expect(sent).toEqual([{ t: 'one-dot', id: 1, one: true }]);
  });

  it('posts the key, null to clear; an equal key posts nothing', () => {
    const { f, p } = frame();
    const sent = (): unknown[] => p.sent.map((s) => s.msg).filter((m) => m.t === 'emphasis');
    const k = '00000000000000a1';
    f.setEmphasis(k);
    f.setEmphasis(k);
    expect(sent()).toEqual([{ t: 'emphasis', id: 1, key: k }]);
    f.setEmphasis(null);
    f.setEmphasis(null);
    expect(sent()).toEqual([
      { t: 'emphasis', id: 1, key: k },
      { t: 'emphasis', id: 1, key: null },
    ]);
    f.dispose();
    f.setEmphasis(k);
    expect(sent()).toHaveLength(2);
  });
});

describe('a frame that shows boxes (ADR-0100)', () => {
  const { spec, frame: content } = mapScene('dark');

  it('posts the places as JSON and the content by itself, once', () => {
    const { f, p } = frame();
    f.setBoxes(spec, content);
    f.setBoxes({ ...spec, focus: [2] }, null);
    const [a, b] = p.sent.slice(1).map((s) => s.msg);
    if (a?.t !== 'boxes' || b?.t !== 'boxes') throw new Error('no boxes');
    expect(a.frame).toBe(content);
    expect(b.frame).toBeNull();
    expect(JSON.parse(b.json)).toMatchObject({ focus: [2], span: [-0.2, -0.75, 20.2, 9.65] });
    expect(p.sent.slice(1).every((s) => s.transfer.length === 0)).toBe(true);
  });

  it('the pointer, a press and the pose are records of the ring', () => {
    const { f } = frame();
    const ring = new FakeRing();
    const views: unknown[] = [];
    ring.view = (...args: unknown[]) => views.push(args[1]);
    f.created(ring);
    f.point({ x: 3, y: 4 });
    f.point(null);
    f.press(5, 6);
    f.setBoxView(0.25, { yaw: 1, pitch: 0.5, distance: 2, target: [0, 1, 0] });
    expect(ring.published.map((r) => [r.kind, r.arg])).toEqual([
      ['overlay', { hover: { kind: 'pointer', x: 3, y: 4 }, box: null }],
      ['overlay', { hover: { kind: 'none' }, box: null }],
      ['select', [5, 6]],
    ]);
    expect(views[0]).toMatchObject({
      mode: 'morph',
      t: 0.25,
      pose: { yaw: 1, distance: 2, projection: { kind: 'perspective' }, depth: 1 },
    });
  });

  it('tells the box and the places, and nothing once disposed', () => {
    const { f } = frame();
    const box = vi.fn();
    const places = vi.fn();
    f.onBox('box', box);
    const off = f.onBox('places', places);
    f.handle({ t: 'box', id: 1, box: 7, click: true });
    f.handle({ t: 'places', id: 1, at: [[1, 2, 1]] });
    expect(box).toHaveBeenCalledWith({ id: 7, click: true });
    expect(places).toHaveBeenCalledWith([[1, 2, 1]]);
    off();
    f.handle({ t: 'places', id: 1, at: [] });
    expect(places).toHaveBeenCalledTimes(1);
    f.dispose();
    f.handle({ t: 'box', id: 1, box: null, click: false });
    expect(box).toHaveBeenCalledTimes(1);
  });
});
