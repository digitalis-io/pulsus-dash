/**
 * An engine frame with its camera controller (plan #68 C2a2 §3.2, §4; ADR-0030): #93's
 * `FrameController` runs on the main thread, where the canvas's DOM listeners are, and sends its
 * camera to the engine frame as a Camera record (`EngineFrame.setCamera`). Its stage is the
 * engine's last completed presentation (`EngineFrame.stage()`): while a new layout is submitted,
 * retried or awaiting its read-back, input keeps using the one on screen, as Canvas 2D uses its
 * last drawn layer. A withdrawn stage (null: none yet, an empty plot, a zero size) aborts a running
 * gesture and restores the committed camera; with no stage every gesture is ignored.
 *
 * | Call | Controller | Engine frame |
 * |---|---|---|
 * | `setSpec` | `setSpec`, then `layoutChanged` | `setSpec` |
 * | `setData`, `setTheme` | `layoutChanged` | same call |
 * | `setTimeWindow` | `setTimeWindow`, `layoutChanged` when it asks | — (the camera carries the view) |
 * | `resize` | `resize`, `layoutChanged` | `resize` |
 * | `setEvents` (C2c1) | the same array: nothing; a band flip (none ↔ some, Canvas 2D's rule): `layoutChanged` | same call |
 * | `setSelection` | — | same call (kept, not drawn) |
 * | `dispose` | `dispose` | `dispose` |
 *
 * Hover, click select and the box band (plan #68 C2b §4.1): the controller's camera and overlay
 * changes are batched and written once per task (`flush`, scheduled with `defer`, default
 * `queueMicrotask`): at most one Camera and one Overlay record, in that order, and every
 * forwarding call above runs the controller, then `flush()`, then the engine frame's call. A
 * click flushes, then sends its Select. `clearHover` emits `hover: null` at once when a hover is
 * shown; the engine's `hover` events are forwarded unless null follows null (Canvas 2D's rule),
 * and its `select` answers as `{source: 'pointer', item}`. `brush` and `commit` come from the
 * controller; `a11y` and `drawn` from the engine frame.
 *
 * The range morph (`controller/morph.ts`): `setTimeWindow(w, 'morph')` starts the controller's
 * tweens; while they run, every animation frame (`requestFrame`) ticks them and writes one Camera
 * record, so the engine redraws its resident data under the moving scale (no data is posted). It
 * arms a reveal: the next line data within `REVEAL_ARM_MS` goes with `reveal` (the worker sweeps it
 * in, then fades out the data drawn before). The value tween's auto domain is computed here from the
 * frame's inputs (`lineAutoDomain`, the Canvas 2D layout the engine mirrors); while it runs the
 * engine draws it as a manual range, so its `a11y` summaries are reported as auto.
 *
 * The refresh follow: `setTimeWindow(w, 'follow')` writes no camera until the controller glides
 * (its data is in, no interaction); the data goes without `reveal` and with no layout change (the
 * Overlay record keeps the pointer), and the glide is one Camera record per animation frame. A
 * follow to the same window (a fixed range's refresh) sends changed data as a crossfade
 * (`transition: 'crossfade'`, ADR-0039: the worker fades the previous chunk by a uniform) while the
 * value range eases through Camera records; the same answer again goes as a cut.
 *
 * While the follow's motion runs (`followMoving`, ADR-0054) the worker's summaries are held, not
 * emitted: each `drawn` carries the window and value axis of the last summary in `glide`. When the
 * motion ends the last summary held goes out; the worker's later ones go out as before.
 */
import type {
  ChartFrame,
  EventMarker,
  FrameData,
  FrameEvents,
  FrameInit,
  FrameSelection,
  FrameSummary,
  GlideView,
  HoverEvent,
  ThemeName,
  TimeMotion,
  TimeWindow,
  VisSpec,
} from './api';
import { defaultLatch } from './canvas2d/Canvas2DEngine';
import { pageViewport, type ViewportWatch } from './canvas2d/viewport';
import { lineAutoDomain } from './canvas2d/draw';
import { REVEAL_ARM_MS, sameSeries } from './controller/morph';
import { FrameController } from './controller/controller';
import type { ControllerDeps, Stage } from './controller/stage';
import type { EngineFrame } from './wasm/frame';

type Listener = (ev: never) => void;

export class ControlledFrame implements ChartFrame {
  private readonly controller: FrameController;
  private readonly listeners = new Map<keyof FrameEvents, Set<Listener>>();
  private readonly offs: (() => void)[] = [];
  private disposed = false;
  /** The batch (plan #68 C2b §4.1): what the next flush writes, and whether one is scheduled. */
  private cameraDirty = false;
  private overlayDirty = false;
  private scheduled = false;
  private readonly defer: (cb: () => void) => void;
  /** The last hover emitted (Canvas 2D's `lastHover`). */
  private lastHover: HoverEvent | null = null;
  /** The last `setEvents` (ADR-0023): [] = none, and no label band. */
  private events: readonly EventMarker[] = [];
  /** The inputs the morph's auto value domain reads. */
  private spec: VisSpec | null = null;
  private data: FrameData | null = null;
  private cssW = 0;
  private cssH = 0;
  /** When a `morph` window change armed the next data's reveal; null: not armed. */
  private armedAt: number | null = null;
  /** When the last Camera record carrying the value tween was written (its a11y comes later). */
  private morphSentAt = -Infinity;
  /** The animation frame of the running morph; null: none. */
  private animation: number | null = null;
  /** The landed summary's timer (ADR-0054); null: none pending. */
  private landing: number | null = null;
  private readonly setTimer: (cb: () => void, ms: number) => number;
  private readonly clearTimer: (id: number) => void;
  /** The canvas is out of the viewport: a follow's glide writes no camera until it lands. */
  private away = false;
  /** A follow's motion: the last summary held (ADR-0054), and what it shows; null: none. */
  private heldA11y: FrameSummary | null = null;
  private glide: GlideView | null = null;
  private readonly now: () => number;
  private readonly requestFrame: (cb: () => void) => number;
  private readonly cancelFrame: (id: number) => void;

  constructor(
    canvas: HTMLCanvasElement,
    init: FrameInit,
    private readonly inner: EngineFrame,
    deps: Partial<Omit<ControllerDeps, 'emit'>> & {
      defer?: (cb: () => void) => void;
      requestFrame?: (cb: () => void) => number;
      cancelFrame?: (id: number) => void;
      /** Whether the canvas is in the viewport; default `pageViewport()`. */
      viewport?: ViewportWatch;
    } = {},
  ) {
    this.now = deps.now ?? (() => performance.now());
    this.setTimer = deps.setTimer ?? ((cb, ms) => Number(setTimeout(cb, ms)));
    this.clearTimer =
      deps.clearTimer ??
      ((id) => {
        clearTimeout(id);
      });
    this.requestFrame = deps.requestFrame ?? ((cb) => requestAnimationFrame(cb));
    this.cancelFrame =
      deps.cancelFrame ??
      ((id) => {
        cancelAnimationFrame(id);
      });
    this.defer =
      deps.defer ??
      ((cb) => {
        queueMicrotask(cb);
      });
    const stage: Stage = {
      model: () => inner.stage(),
      redraw: () => {
        this.cameraDirty = true;
        this.schedule();
        // A tween the controller started on its own (a follow released by a timer or the pointer).
        this.animate();
      },
      hover: () => {
        this.overlayDirty = true;
        this.schedule();
      },
      clearHover: () => {
        if (this.lastHover !== null) {
          this.lastHover = null;
          this.emit('hover', null);
        }
        this.overlayDirty = true;
        this.schedule();
      },
      select: (p) => {
        this.flush();
        if (!this.disposed) inner.select(p.x, p.y);
      },
      boxChanged: () => {
        this.overlayDirty = true;
        this.schedule();
      },
      autoDomain: () =>
        this.spec === null
          ? null
          : lineAutoDomain({
              spec: this.spec,
              data: this.data,
              cssW: this.cssW,
              cssH: this.cssH,
              events: this.events,
            }),
    };
    this.controller = new FrameController(
      canvas,
      init,
      stage,
      {
        now: this.now,
        setTimer: this.setTimer,
        clearTimer: this.clearTimer,
        wheelLatch: deps.wheelLatch ?? defaultLatch(),
        emit: (e, ev) => {
          this.emit(e, ev);
        },
      },
      null,
    );
    this.offs.push(
      (deps.viewport ?? pageViewport())(canvas, (inView) => {
        this.away = !inView;
        // Back in view mid-glide: the next animation frame writes the camera on screen.
        if (inView) this.animate();
      }),
      inner.onStage((s) => {
        if (s === null) this.controller.abortGesture();
      }),
      inner.on('a11y', (ev) => {
        // A summary of a value tween frame (written up to a few frames ago) is an auto axis.
        const va = ev.valueAxis;
        const morphed =
          va !== null &&
          va.manual &&
          (this.controller.valueMorphing || this.now() - this.morphSentAt < 500);
        const s = morphed ? { ...ev, valueAxis: { ...va, manual: false } } : ev;
        if (this.controller.followMoving) {
          // A glide frame: held, so no frame of the motion renders the page (ADR-0054).
          this.heldA11y = s;
          this.glide = { fromMs: s.fromMs, toMs: s.toMs, valueAxis: s.valueAxis };
          return;
        }
        this.heldA11y = null;
        this.glide = null;
        this.clearLanding();
        this.emit('a11y', s);
      }),
      inner.on('drawn', (ev) => {
        const g = this.glide;
        this.emit('drawn', g === null ? ev : { ...ev, glide: g });
      }),
      inner.on('hover', (ev) => {
        if (ev === null && this.lastHover === null) return;
        this.lastHover = ev;
        this.emit('hover', ev);
      }),
      inner.on('select', (ev) => {
        this.emit('select', { source: 'pointer', item: ev.item });
      }),
    );
  }

  /** The batched camera, then the overlay, to the engine frame now (plan #68 C2b §4.1). */
  flush(): void {
    if (this.disposed) return;
    const c = this.controller;
    if (this.cameraDirty) {
      this.cameraDirty = false;
      const view = c.view;
      if (c.valueMorphing) this.morphSentAt = this.now();
      if (view !== null) this.inner.setCamera({ view, value: c.valueView, band: c.bandHold });
    }
    if (this.overlayDirty) {
      this.overlayDirty = false;
      const key = c.keyIndex;
      const p = c.pointer;
      this.inner.setOverlay({
        hover:
          key !== null
            ? { kind: 'key', index: key }
            : p !== null
              ? { kind: 'pointer', x: p.x, y: p.y }
              : { kind: 'none' },
        box: c.box(),
      });
    }
  }

  /** One flush per task: the input events of a task write one Camera and one Overlay at most. */
  private schedule(): void {
    if (this.scheduled || this.disposed) return;
    this.scheduled = true;
    this.defer(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  /** While a tween runs: tick it and write its camera once per animation frame. */
  private animate(): void {
    if (this.disposed || this.animation !== null || !this.controller.animating) return;
    this.animation = this.requestFrame(() => {
      this.animation = null;
      if (this.disposed) return;
      this.controller.tick(this.now());
      // Off screen, a follow's glide frames are not drawn: the worker draws the landed camera only
      // (ADR-0054), so it spends its frames on the charts in view.
      if (this.away && this.controller.followMoving) {
        this.animate();
        return;
      }
      this.cameraDirty = true;
      // A pointer on a moving plot: the engine reads the hover at it again.
      if (this.controller.pointer !== null) this.overlayDirty = true;
      this.flush();
      if (!this.controller.followMoving) this.releaseA11y();
      this.animate();
    });
  }

  setSpec(spec: VisSpec): void {
    if (this.disposed) return;
    this.spec = spec;
    this.controller.setSpec(spec);
    this.controller.layoutChanged();
    this.flush();
    this.inner.setSpec(spec);
  }

  setData(data: FrameData): void {
    if (this.disposed) return;
    const prev = this.data;
    this.data = data;
    const armed = this.armedAt !== null && this.now() - this.armedAt < REVEAL_ARM_MS;
    const line =
      this.spec?.kind === 'line' &&
      data.kind === 'series' &&
      prev?.kind === 'series' &&
      data.series !== prev.series;
    // A refresh's data (the follow): no reveal, no layout change, the hover kept at the pointer.
    const follow = data.kind === 'series' && this.controller.followData();
    const reveal = line && armed && !follow;
    if (reveal) this.armedAt = null;
    // New data for a morphed range: the auto value domain glides to it.
    if (line && !follow && (armed || this.controller.animating)) {
      this.controller.startValueMorph();
    }
    if (follow) {
      this.cameraDirty = true;
      this.overlayDirty = true;
    } else {
      this.controller.layoutChanged();
    }
    this.flush();
    // A fixed range's refresh: the changed points crossfade under the easing value range.
    const fade =
      line && follow && this.controller.followInPlace && !sameSeries(prev.series, data.series);
    this.inner.setData(fade ? { ...data, transition: 'crossfade' } : data, reveal);
    this.animate();
  }

  setTimeWindow(w: TimeWindow, motion: TimeMotion = 'cut'): void {
    if (this.disposed) return;
    const line = this.spec?.kind === 'line';
    const morph = motion === 'morph' && line;
    const m = morph ? 'morph' : motion === 'follow' && line ? 'follow' : 'cut';
    this.armedAt = morph ? this.now() : null;
    if (this.controller.setTimeWindow(w, m)) this.controller.layoutChanged();
    this.flush();
    this.animate();
  }

  setTheme(t: ThemeName): void {
    if (this.disposed) return;
    this.controller.layoutChanged();
    this.flush();
    this.inner.setTheme(t);
  }

  /**
   * The event markers (plan #68 C2c1 §4.1): the label band appears or goes when the frame gains its
   * first event or loses its last, which moves the plot: a layout change, as in Canvas 2D.
   */
  setEvents(events: readonly EventMarker[]): void {
    if (this.disposed || events === this.events) return;
    const band = this.events.length > 0 !== events.length > 0;
    this.events = events;
    if (band) this.controller.layoutChanged();
    this.flush();
    this.inner.setEvents(events);
  }

  setSelection(sel: FrameSelection | null): void {
    if (this.disposed) return;
    this.flush();
    this.inner.setSelection(sel);
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    if (this.disposed) return;
    this.cssW = cssWidth;
    this.cssH = cssHeight;
    this.controller.resize(cssWidth, cssHeight);
    this.controller.layoutChanged();
    this.flush();
    this.inner.resize(cssWidth, cssHeight, dpr);
  }

  /** ADR-0027: the engine draws lines only; a geomap stays on Canvas 2D (#234). */
  setFocusMark(): void {
    // The engine draws no geomap.
  }

  /** ADR-0027: a no-op on the engine's kinds. */
  cameraKey(): void {
    // The engine draws no geomap.
  }

  on<E extends keyof FrameEvents>(e: E, cb: (ev: FrameEvents[E]) => void): () => void {
    if (this.disposed) return () => undefined;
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

  dispose(): void {
    if (this.disposed) return;
    this.clearLanding();
    this.disposed = true;
    if (this.animation !== null) this.cancelFrame(this.animation);
    this.animation = null;
    this.controller.dispose();
    for (const off of this.offs.splice(0)) off();
    this.listeners.clear();
    this.inner.dispose();
  }

  /** The motion ended: the last summary held goes out (the worker's next ones follow it). */
  private releaseA11y(): void {
    const s = this.heldA11y;
    this.heldA11y = null;
    this.glide = null;
    if (s === null || this.disposed) return;
    // In a task of its own: the page's render does not hold this animation frame.
    this.clearLanding();
    this.landing = this.setTimer(() => {
      this.landing = null;
      if (!this.disposed) this.emit('a11y', s);
    }, 0);
  }

  /** A newer summary replaces the landed one still pending. */
  private clearLanding(): void {
    if (this.landing !== null) this.clearTimer(this.landing);
    this.landing = null;
  }

  private emit<E extends keyof FrameEvents>(e: E, ev: FrameEvents[E]): void {
    for (const cb of [...(this.listeners.get(e) ?? [])]) (cb as (x: FrameEvents[E]) => void)(ev);
  }
}
