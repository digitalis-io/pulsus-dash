/**
 * The main-thread side of one engine frame (plan #68 C1 §3.5, §4.2; C2a1 §4.4; C2a2 §3.2, §3.3;
 * ADR-0019, ADR-0030, D-PROTO). Spec, data and theme are messages to the render worker; the camera
 * and the size are input ring records (`ring.ts`), held until the worker reports the frame
 * `created` and then enqueued in the order of their calls; the worker's events come back through
 * `handle`. The camera comes only from `setCamera`: `ControlledFrame` runs the camera controller
 * on the main thread and sends it. Series data is cloned (the caller keeps its arrays); heatmap and
 * scalar data are not drawn by the engine yet and go as `null`. Event markers go as their times
 * (`events`, plan #68 C2c1), the selection as its keys and interval (`selection`, C2c2).
 * Nothing is sent or emitted after `dispose`.
 *
 * | Call or event | Behaviour |
 * |---|---|
 * | `setCamera(c)` | a Camera record (view, value: null = auto, band: null = measured) |
 * | `setSpec(s)` | a message |
 * | `setEvents(e)` (C2c1) | an `events` message of every `atMs`, for an array new by identity |
 * | `setSelection(s)` (C2c2) | a `selection` message of its keys and interval, unless equal to the last one posted |
 * | `setEmphasis(k)` (#535) | an `emphasis` message of the key (null: none), unless equal to the last one posted |
 * | `stage` | `stage()` is the last completed presentation's: only an event of the latest `resize()` call counts (none while a Resize is held or unpublished, and only for that call's seq); every `resize()` blocks it until then; a zero size makes it null at once. `onStage` on every change |
 * | Camera, Resize before `created` | held, the latest per kind; on `created` enqueued in call order |
 * | `drawn` | only for the latest `resize()` call: none while a Resize is held or unpublished, and only when the event's `rseq` is that call's seq; reported with the caller's values, never at 0, with its `chart-draw` measure and a `chart-present` mark (C2d1) |
 * | `applied`, `drawn` seqs | extended to 53 bits against the frame's last published seq: the acks `settled()` compares |
 * | `setOverlay(o)` (C2b) | an Overlay record (the hover and the box band); before `created` held, the latest |
 * | `select(x, y)` (C2b) | a Select record; before `created` dropped (no stage can exist yet) |
 * | `hover` (C2b) | for the latest Overlay, or an earlier one of the pointer's current run (its uninterrupted moves): none from before a leave or a key, nor while one of those is held or unpublished |
 * | `select` (C2b) | forwarded as `{source: 'pointer', item}`: it answers what was on screen |
 * | `setData(d)` (D2) | a series array registered against a chunk of this worker's epoch (`chunkRefs`) → `data-chunk`; else the values |
 * | `chunk-missing` (D2) | the values of the last `setData`, when it went by reference to that chunk |
 */
import {
  BOX_FOV,
  boxWire,
  type BoxesSpec,
  type BoxEvents,
  type BoxFrame,
  type BoxPose,
} from '../api';
import type {
  EventMarker,
  FrameData,
  FrameEvents,
  FrameInit,
  FrameSelection,
  HoverEvent,
  PlotRect,
  ThemeName,
  ValueRange,
  VisSpec,
} from '../api';
import { REC_OVERLAY, REC_RESIZE } from './layout.gen';

import type { FrameEvent, MainToRender, SeriesMessage, StageWire, ViewWire } from './protocol';
import { refOf, refStats } from './chunkRefs';
import { extendSeq } from './ring';

/** The engine camera a Camera record carries: null value = auto, null band = measured. */
export interface CameraState {
  readonly view: { readonly lo: number; readonly hi: number };
  readonly value: ValueRange | null;
  readonly band: number | null;
}

/**
 * The geometry of the frame on screen, as the camera controller reads it (mirrors
 * `controller/stage.ts`; this directory imports only `../api`, T03-001).
 */
export interface StageModel {
  readonly plot: PlotRect;
  readonly valueDomain: ValueRange | null;
  readonly labelW: number;
  readonly pickCount: number;
  /** The 3D form's box depth (#69 Part 1), world units; absent from an older worker. */
  readonly boxDepth?: number;
}

/** What an Overlay record carries (plan #68 C2b §3.4): the hover and the box band, CSS px. */
export interface OverlayState {
  readonly hover:
    | { readonly kind: 'none' }
    | { readonly kind: 'pointer'; readonly x: number; readonly y: number }
    | { readonly kind: 'key'; readonly index: number };
  readonly box: { readonly x0: number; readonly x: number } | null;
}

/** An engine frame (plan #68 C2a2 §3.2): `ControlledFrame` drives its camera. */
export interface EngineFrame {
  setSpec(s: VisSpec): void;
  /** `reveal` (the range morph): the data sweeps in over the data drawn before. */
  setData(d: FrameData, reveal?: boolean): void;
  setTheme(t: ThemeName): void;
  setEvents(e: readonly EventMarker[]): void;
  /** `cut` (#69 Part 1): the waterfall's front changes at once (reduced motion). */
  setSelection(s: FrameSelection | null, o?: { readonly cut?: boolean }): void;
  /** The host's emphasised series (#535); null = none. */
  setEmphasis?(key: string | null): void;
  /** One dot on the crosshair (T27-016). */
  setOneDot?(one: boolean): void;
  resize(cssW: number, cssH: number, dpr: number): void;
  setCamera(c: CameraState): void;
  /** The hover and the box band (plan #68 C2b §4.2). */
  setOverlay(o: OverlayState): void;
  /** A click at CSS px (x, y): answered with `select` against the presentation on screen. */
  select(x: number, y: number): void;
  /** The 3D view (#69 Part 1, ADR-0044): a View record, held before `created`. */
  setView3d(r: ViewWire): void;
  /** The time zone's offsets over the window (#69 Part 1 §4.1): `[start, offset, …]` ms. */
  setZone(pairs: Float64Array): void;
  /** The last completed presentation's stage; null before the first, when withdrawn, at size 0. */
  stage(): StageModel | null;
  /** Called on every change of `stage()`; returns the unsubscribe. */
  onStage(cb: (s: StageModel | null) => void): () => void;
  on<E extends 'a11y' | 'drawn' | 'hover' | 'select'>(
    e: E,
    cb: (ev: FrameEvents[E]) => void,
  ): () => void;
  dispose(): void;
}

/** What a frame needs of the input ring (`ring.ts`). */
export interface FrameRing {
  camera(frame: number, c: CameraState): void;
  view(frame: number, r: ViewWire): void;
  resize(frame: number, cssW: number, cssH: number, dpr: number): void;
  overlay(frame: number, o: OverlayState): void;
  select(frame: number, x: number, y: number): void;
  onPublish(frame: number, cb: (kind: number, seq: number) => void): void;
  unpublished(frame: number): number;
  drop(frame: number): void;
}

export interface Port {
  postMessage(msg: MainToRender, transfer?: Transferable[]): void;
}

type Listener = (ev: never) => void;

function series(data: FrameData): SeriesMessage[] | null {
  if (data.kind !== 'series') return null;
  return data.series.map((s) => ({
    key: s.key,
    names: Object.keys(s.labels),
    values: Object.values(s.labels),
    t: s.timestamps,
    v: s.values,
  }));
}

const sameStage = (a: StageModel | null, b: StageModel | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.plot.x === b.plot.x &&
    a.plot.y === b.plot.y &&
    a.plot.width === b.plot.width &&
    a.plot.height === b.plot.height &&
    a.labelW === b.labelW &&
    a.pickCount === b.pickCount &&
    (a.valueDomain === b.valueDomain ||
      (a.valueDomain !== null &&
        b.valueDomain !== null &&
        a.valueDomain.min === b.valueDomain.min &&
        a.valueDomain.max === b.valueDomain.max)));

/** The controller's view of a reported stage. */
const stageOf = (w: StageWire | null): StageModel | null =>
  w === null
    ? null
    : {
        plot: w.plot,
        valueDomain: w.domain,
        labelW: w.labelW,
        pickCount: w.pickCount,
        ...(w.boxDepth === undefined ? {} : { boxDepth: w.boxDepth }),
      };

/**
 * The code point of each event kind's glyph (`theme/glyphs.ts` `EventGlyph`, ADR-0023; 0: none):
 * the labels the engine draws (#69 Part 1).
 */
const EVENT_GLYPH: Readonly<Record<EventMarker['kind'], number>> = {
  deploy: 0x25c6,
  config: 0x2699,
  flag: 0x2691,
  annotation: 0,
};

/** Resize seqs kept for `drawn`. */
const KEEP_RESIZES = 8;

type Size = readonly [number, number, number];

/**
 * Equal keys (in order) and interval; null equals only null: `canvas2d/gesture.ts`
 * `sameSelection`'s rule (T03-001 keeps this module apart from the Canvas 2D engine).
 */
function sameSelection(a: FrameSelection | null, b: FrameSelection | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.fromMs === b.fromMs &&
    a.toMs === b.toMs &&
    a.keys.length === b.keys.length &&
    a.keys.every((k, i) => k === b.keys[i])
  );
}

export class WasmFrame implements EngineFrame {
  private readonly listeners = new Map<keyof FrameEvents, Set<Listener>>();
  private readonly boxCbs: { [E in keyof BoxEvents]: Set<(ev: BoxEvents[E]) => void> } = {
    places: new Set(),
    box: new Set(),
  };
  private disposed = false;
  private kind: VisSpec['kind'] | 'boxes' = 'line';
  /** The last `setEvents` array (plan #68 C2c1 §3.3): a new array is sent, the same one is not. */
  private events: readonly EventMarker[] | null = null;
  /** The last selection posted (plan #68 C2c2 §3.1); `undefined` before the first call. */
  private selection: FrameSelection | null | undefined = undefined;
  /** The last emphasised series posted (#535). */
  private emphasis: string | null = null;
  private oneDot = false;
  /** The last completed presentation's stage, and its listeners (plan #68 C2a2 §3.3). */
  private stageNow: StageModel | null = null;
  private readonly stageCbs = new Set<(s: StageModel | null) => void>();
  /** Set by every `resize()` call; cleared by a `stage` or `drawn` of that call's seq. */
  private stageBlocked = false;
  private ring: FrameRing | null = null;
  /** Before `created`: the latest Camera, Resize, Overlay and View, in the order of their last call. */
  private readonly held = new Map<
    'camera' | 'resize' | 'overlay' | 'view',
    (r: FrameRing) => void
  >();
  /** The comparison layers last posted (#69 Part 1 §4.5), by identity; null: none. */
  private comparison: unknown = null;

  /** The last published Overlay's seq (53-bit), and whether a later one is still unpublished. */
  private lastOseq = 0;
  private overlayUnpublished = false;
  /**
   * The first Overlay of the pointer's current run: while it moves, each answer since then is a
   * place it was just at, and is shown. An Overlay that is not the pointer's, or its first one,
   * starts a run, so no answer from before a leave or a key is.
   */
  private runOseq = 0;
  private pointerRun = false;
  /** Whether the unpublished Overlay (and each one it replaced) only moves the pointer on. */
  private runsOn = true;
  /** The latest `resize()` call, and whether its record is still unpublished. */
  private size: Size = [0, 0, 1];
  private resizeUnpublished = false;
  /** Published Resize seqs → the call they carry (the last 8). */
  private readonly resizes = new Map<number, Size>();
  /** The 53-bit seqs: the last Resize and the last record published; the two acks. */
  private lastRseq = 0;
  private lastSeq = 0;
  private applied = 0;
  private drawnSeq = 0;
  /** The last `setData`, when it went by reference: its values go on `chunk-missing`. */
  private byRef: { readonly chunk: number; readonly data: FrameData } | null = null;
  /** The fit window last posted (#304 §A.3); `null` / `null` = none. */
  private fitFrom: number | null = null;
  private fitTo: number | null = null;

  /** The ChartFrame's `FrameInit.id` (the test build's hooks find frames by it). */
  get frameId(): string | null {
    return this.init.id ?? null;
  }

  constructor(
    private readonly port: Port,
    readonly id: number,
    canvas: OffscreenCanvas,
    private readonly init: FrameInit,
    private readonly onFail: (reason: string) => void,
    /** The worker's boot epoch (plan #68 D2 §3.2); 0: no chunk references (ST). */
    private readonly epoch = 0,
  ) {
    port.postMessage({ t: 'create', id, canvas, frameId: init.id ?? null }, [canvas]);
  }

  /**
   * The worker could not resolve a `data-chunk` (plan #68 D2 §4.2: evicted, or of another epoch):
   * the values of the last `setData` go instead, if that was this chunk.
   */
  chunkMissing(chunk: number): void {
    const d = this.byRef;
    if (d === null || d.chunk !== chunk) return;
    this.byRef = null;
    this.post({ t: 'data', id: this.id, series: series(d.data) });
  }

  private post(msg: MainToRender): void {
    if (!this.disposed) this.port.postMessage(msg);
  }

  /** A record now if the frame is created, else held (replacing the kind's earlier one). */
  private record(kind: 'camera' | 'resize' | 'overlay' | 'view', go: (r: FrameRing) => void): void {
    if (this.disposed) return;
    if (this.ring !== null) {
      go(this.ring);
      return;
    }
    this.held.delete(kind);
    this.held.set(kind, go);
  }

  setSpec(spec: VisSpec): void {
    this.kind = spec.kind;
    this.post({ t: 'spec', id: this.id, json: JSON.stringify(spec) });
  }

  /**
   * The data (plan #68 D2 §4.2): a series array registered against a chunk of this worker's epoch
   * goes by reference (`data-chunk`); anything else by value, as before.
   */
  setData(data: FrameData, reveal = false): void {
    if (this.disposed) return;
    this.postComparison(data);
    // The fit first (#304 §A.3), when it changed: the build that takes the data reads it.
    const fit = data.kind === 'series' ? data.fit : undefined;
    const from = fit?.fromMs ?? null;
    const to = fit?.toMs ?? null;
    if (from !== this.fitFrom || to !== this.fitTo) {
      this.fitFrom = from;
      this.fitTo = to;
      this.post({ t: 'fit', id: this.id, fromMs: from, toMs: to });
    }
    const fade = data.kind === 'series' && data.transition === 'crossfade';
    const sweep = reveal && data.kind === 'series';
    const ref = data.kind === 'series' ? refOf(data.series) : undefined;
    if (ref !== undefined && this.epoch !== 0 && ref.epoch === this.epoch) {
      this.byRef = { chunk: ref.chunk, data };
      refStats.byRef++;
      this.post({
        t: 'data-chunk',
        id: this.id,
        chunk: ref.chunk,
        epoch: ref.epoch,
        ...(fade ? { crossfade: true as const } : {}),
        ...(sweep ? { reveal: true as const } : {}),
      });
      return;
    }
    this.byRef = null;
    this.post({
      t: 'data',
      id: this.id,
      series: series(data),
      ...(fade ? { crossfade: true as const } : {}),
      ...(sweep ? { reveal: true as const } : {}),
    });
  }

  /** The comparison layers of a single-series line (#69 Part 1 §4.5), when they changed. */
  private postComparison(data: FrameData): void {
    const layers = data.kind === 'series' ? (data.comparison ?? null) : null;
    if (layers === this.comparison) return;
    this.comparison = layers;
    this.post({
      t: 'comparison',
      id: this.id,
      layers: (layers ?? []).map((l) => ({
        offsetDays: l.offset === '1d' ? 1 : 7,
        state: l.state === 'loading' ? 0 : l.state === 'ready' ? 1 : 2,
        series:
          l.series === null
            ? null
            : {
                key: l.series.key,
                names: Object.keys(l.series.labels),
                values: Object.values(l.series.labels),
                t: l.series.timestamps,
                v: l.series.values,
              },
      })),
    });
  }

  /** ADR-0100: the frame shows boxes; `f` null: the content is as it was. */
  setBoxes(s: BoxesSpec, f: BoxFrame | null): void {
    this.kind = 'boxes';
    this.post({ t: 'boxes', id: this.id, json: JSON.stringify(boxWire(s)), frame: f });
  }

  /** ADR-0100: how far the scene stands and from where it is seen, as a View record. */
  setBoxView(t: number, p: BoxPose): void {
    this.setView3d({
      mode: 'morph',
      t,
      p: t,
      pose: { ...p, projection: { kind: 'perspective', fovY: BOX_FOV }, depth: 1 },
    });
  }

  point(at: { readonly x: number; readonly y: number } | null): void {
    this.setOverlay({
      hover: at === null ? { kind: 'none' } : { kind: 'pointer', ...at },
      box: null,
    });
  }

  press(x: number, y: number): void {
    this.select(x, y);
  }

  onBox<E extends keyof BoxEvents>(e: E, cb: (ev: BoxEvents[E]) => void): () => void {
    const set = this.boxCbs[e];
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  }

  onDrawn(cb: () => void): () => void {
    return this.on('drawn', cb);
  }

  setCamera(c: CameraState): void {
    this.record('camera', (r) => {
      r.camera(this.id, c);
    });
  }

  /** The last View record sent (the test build's `view` hook reads the camera from it). */
  lastView: ViewWire | null = null;

  /** The 3D view (#69 Part 1 §3.6): one View record per change, coalesced in the ring. */
  setView3d(v: ViewWire): void {
    this.lastView = v;
    this.record('view', (r) => {
      r.view(this.id, v);
    });
  }

  /** The time zone's offsets (#69 Part 1 §4.1): the controller sends them as the window moves. */
  setZone(pairs: Float64Array): void {
    this.post({ t: 'zone', id: this.id, pairs });
  }

  setTheme(theme: ThemeName): void {
    this.post({ t: 'theme', id: this.id, theme: theme === 'light' ? 1 : 0 });
  }

  /** The hover and the box band (plan #68 C2b §4.2): an Overlay record, held before `created`. */
  setOverlay(o: OverlayState): void {
    const pointer = o.hover.kind === 'pointer';
    this.runsOn = this.runsOn && pointer && this.pointerRun;
    this.pointerRun = pointer;
    this.record('overlay', (r) => {
      this.overlayUnpublished = true;
      r.overlay(this.id, o);
    });
  }

  /** A click: a Select record; dropped before `created`, when no stage can exist yet. */
  select(x: number, y: number): void {
    if (this.disposed || this.ring === null) return;
    this.ring.select(this.id, x, y);
  }

  /**
   * The event markers (plan #68 C2c1 §3.3): an `events` message with every `atMs`, in call order
   * (NaN kept), for each array that differs by identity from the last one.
   */
  setEvents(events: readonly EventMarker[]): void {
    if (this.disposed || events === this.events) return;
    this.events = events;
    const atMs = Float64Array.from(events, (e) => e.atMs);
    // #69 Part 1: with events, their labels and ranges too (none: the worker clears them).
    this.post(
      events.length === 0
        ? { t: 'events', id: this.id, atMs }
        : {
            t: 'events',
            id: this.id,
            atMs,
            endMs: Float64Array.from(events, (e) => e.endMs ?? NaN),
            ids: events.map((e) => e.id),
            glyphs: Uint32Array.from(events, (e) => EVENT_GLYPH[e.kind]),
            titles: events.map((e) => e.title),
          },
    );
  }

  /** Kept by the routing frame; drawn from C2 on. */
  /**
   * The page selection (plan #68 C2c2 §3.1): a `selection` message of its keys and interval
   * (`null`: no keys, no interval), unless equal to the last one posted; the first call always
   * posts.
   */
  setSelection(sel: FrameSelection | null, o?: { readonly cut?: boolean }): void {
    if (this.disposed) return;
    if (this.selection !== undefined && sameSelection(this.selection, sel)) return;
    this.selection =
      sel === null ? null : { keys: [...sel.keys], fromMs: sel.fromMs, toMs: sel.toMs };
    this.post({
      t: 'selection',
      id: this.id,
      keys: sel === null ? [] : [...sel.keys],
      fromMs: sel?.fromMs ?? null,
      toMs: sel?.toMs ?? null,
      cut: o?.cut === true,
    });
  }

  /**
   * The host's emphasised series (#535): an `emphasis` message of its key (`null`: none), unless
   * equal to the last one posted.
   */
  setEmphasis(key: string | null): void {
    if (this.disposed || key === this.emphasis) return;
    this.emphasis = key;
    this.post({ t: 'emphasis', id: this.id, key });
  }

  /** One dot on the crosshair (T27-016): a `one-dot` message, unless it is so already. */
  setOneDot(one: boolean): void {
    if (this.disposed || one === this.oneDot) return;
    this.oneDot = one;
    this.post({ t: 'one-dot', id: this.id, one });
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    if (this.disposed) return;
    const size: Size = [cssWidth, cssHeight, dpr];
    this.size = size;
    // The stage on screen is not this size's until its presentation reports (plan #68 C2a2 §3.3);
    // the worker draws nothing at a zero size, so the stage goes at once.
    this.stageBlocked = true;
    if (!(cssWidth > 0 && cssHeight > 0)) this.setStage(null);
    this.record('resize', (r) => {
      this.resizeUnpublished = true;
      r.resize(this.id, size[0], size[1], size[2]);
    });
  }

  stage(): StageModel | null {
    return this.stageNow;
  }

  onStage(cb: (s: StageModel | null) => void): () => void {
    if (this.disposed) return () => undefined;
    this.stageCbs.add(cb);
    return () => {
      this.stageCbs.delete(cb);
    };
  }

  private setStage(s: StageModel | null): void {
    if (sameStage(s, this.stageNow)) return;
    this.stageNow = s;
    for (const cb of [...this.stageCbs]) cb(s);
  }

  /** An event of presentation `rseq` is of the latest `resize()` call (and unblocks the stage). */
  private current(rseq: number): boolean {
    if (this.held.has('resize') || this.resizeUnpublished) return false;
    if (extendSeq(this.lastSeq, rseq) !== this.lastRseq) return false;
    this.stageBlocked = false;
    return true;
  }

  /** The worker created the frame: its held records go to the ring, in call order. */
  created(ring: FrameRing): void {
    if (this.disposed || this.ring !== null) return;
    this.ring = ring;
    ring.onPublish(this.id, (kind, seq) => {
      this.published(kind, seq);
    });
    const held = [...this.held.values()];
    this.held.clear();
    for (const go of held) go(ring);
  }

  private published(kind: number, seq: number): void {
    this.lastSeq = seq;
    if (kind === REC_OVERLAY) {
      this.lastOseq = seq;
      if (!this.runsOn) this.runOseq = seq;
      this.runsOn = true;
      this.overlayUnpublished = false;
      return;
    }
    if (kind !== REC_RESIZE) return;
    // A published Resize is always the latest call: an unpublished one is replaced by later calls.
    this.resizeUnpublished = false;
    this.lastRseq = seq;
    this.resizes.set(seq, this.size);
    for (const k of this.resizes.keys()) {
      if (this.resizes.size <= KEEP_RESIZES) break;
      this.resizes.delete(k);
    }
  }

  /** The highest presentation seq reported `drawn` (53-bit; the probe's `frozen`). */
  drawnSeqNow(): number {
    return this.drawnSeq;
  }

  /**
   * Nothing held or unpublished, every published record applied and, at a non-zero size, the last
   * one presented (`__dashProbe.settle`, plan #68 C2a1 §3.4).
   */
  settled(): boolean {
    if (this.held.size > 0 || (this.ring?.unpublished(this.id) ?? 0) > 0) return false;
    if (this.applied < this.lastSeq) return false;
    const [w, h] = this.size;
    return !(w > 0 && h > 0) || this.drawnSeq >= this.lastSeq;
  }

  on<E extends keyof FrameEvents>(e: E, cb: (ev: FrameEvents[E]) => void): () => void {
    let set = this.listeners.get(e);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(e, set);
    }
    const fn = cb as Listener;
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  private emit<E extends keyof FrameEvents>(e: E, ev: FrameEvents[E]): void {
    for (const cb of [...(this.listeners.get(e) ?? [])]) (cb as (x: FrameEvents[E]) => void)(ev);
  }

  /** An event of the render worker for this frame. */
  handle(ev: FrameEvent): void {
    if (this.disposed) return;
    switch (ev.t) {
      case 'a11y':
        // ADR-0027 §6: no geomap is drawn here.
        this.emit('a11y', { ...ev.ev, geo: null });
        return;
      case 'applied':
        this.applied = Math.max(this.applied, extendSeq(this.lastSeq, ev.seq));
        return;
      case 'created':
        return;
      case 'hover':
        // The latest Overlay's hover counts (plan #68 C2b §4.2), and while the pointer moves on, each
        // one of its run: the worker answers a little behind, and dropping every answer but the
        // last would freeze the readout until the pointer rests.
        if (this.held.has('overlay') || !this.runsOn) return;
        {
          const seq = extendSeq(this.lastSeq, ev.oseq);
          if (seq < this.runOseq || seq > this.lastOseq) return;
        }
        this.emit('hover', withNoValue(ev.ev));
        return;
      case 'select':
        this.emit('select', { source: 'pointer', item: ev.item });
        return;
      case 'box':
        for (const cb of [...this.boxCbs.box]) cb({ id: ev.box, click: ev.click });
        return;
      case 'places':
        for (const cb of [...this.boxCbs.places]) cb(ev.at);
        return;
      case 'stage':
        if (!this.current(ev.rseq)) return;
        this.setStage(stageOf(ev.stage));
        return;
      case 'drawn': {
        this.drawnSeq = Math.max(this.drawnSeq, extendSeq(this.lastSeq, ev.seq));
        if (!this.current(ev.rseq)) return;
        const size = this.resizes.get(this.lastRseq);
        if (size === undefined) return;
        const [w, h, dpr] = size;
        if (!(w > 0 && h > 0)) return;
        try {
          performance.measure('chart-draw', {
            start: ev.startMs,
            end: ev.endMs,
            detail: { kind: this.kind, series: ev.series, frame: this.init.id ?? null },
          });
          performance.clearMeasures('chart-draw');
          // The presented frame, where `drawn` is emitted (the frame benches, plan #68 C2d1 §1).
          performance.mark('chart-present', { detail: { frame: this.init.id ?? null } });
          performance.clearMarks('chart-present');
        } catch {
          // The User Timing API is optional: drawing does not depend on it.
        }
        this.emit('drawn', { cssWidth: w, cssHeight: h, dpr });
        return;
      }
      case 'failed':
        this.onFail(ev.reason);
        return;
    }
  }

  /** The worker this frame was on is gone: silent from now on, nothing posted. */
  detach(): void {
    this.disposed = true;
    this.held.clear();
    this.listeners.clear();
    this.stageCbs.clear();
    this.boxCbs.places.clear();
    this.boxCbs.box.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.ring?.drop(this.id);
    this.held.clear();
    this.post({ t: 'dispose', id: this.id });
    this.disposed = true;
    this.listeners.clear();
    this.stageCbs.clear();
    this.boxCbs.places.clear();
    this.boxCbs.box.clear();
  }
}

/**
 * `h` with each row value the worker sent as null read as NaN (#407, T27-002): JSON has no NaN, so
 * a missing value a line draws as 0 (`nulls` `zero`) arrives as null; the tooltip reads "no value".
 */
function withNoValue(h: HoverEvent | null): HoverEvent | null {
  if (h === null || h.tMs === null) return h;
  if (!h.rows.some((r) => (r.value as number | null) === null)) return h;
  return {
    ...h,
    rows: h.rows.map((r) => ((r.value as number | null) === null ? { ...r, value: NaN } : r)),
  };
}
