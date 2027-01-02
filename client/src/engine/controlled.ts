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
 * | `setSpec` | `setSpec`, then `layoutChanged` but for other colours alone | `setSpec` |
 * | `setData`, `setTheme` | `layoutChanged` | same call |
 * | `setTimeWindow` | `setTimeWindow`, `layoutChanged` when it asks | — (the camera carries the view) |
 * | `resize` | `resize`, `layoutChanged` | `resize` |
 * | `setEvents` (C2c1) | the same array: nothing; a band flip (none ↔ some, Canvas 2D's rule): `layoutChanged` | same call |
 * | `setSelection` | — | same call (kept, not drawn) |
 * | `setEmphasis` (#535) | — | same call |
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
import { REVEAL_ARM_MS, sameKeys, sameSeries } from './controller/morph';
import { FrameController } from './controller/controller';
import { ViewController, type ViewClock } from './controller/view';
import { windowZone } from './zones';

/** A pointer that moves less than this between down and up is a click, CSS px. */
const CLICK_SLOP_PX = 4;
/** The 3D drag's pointer id while two touches pan (no pointer has a negative id). */
const TWO_FINGERS = -2;
/** A trackpad's two-finger scroll keeps panning for this long after its last pan event, ms. */
const SCROLL_PAN_MS = 150;
/** Shift + an arrow key: the direction the 3D view pans (owner decision 2026-12-01). */
const PAN_KEYS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
import type { ControllerDeps, Stage } from './controller/stage';
import type { EngineFrame } from './wasm/frame';
import { sameButColours } from './specSeries';
// Reduced motion (VL-016 as amended): the Motion preference over the system setting; the morph cuts.
import { reducedMotion } from '../theme/motion';

type Listener = (ev: never) => void;

export class ControlledFrame implements ChartFrame {
  private readonly controller: FrameController;
  private readonly listeners = new Map<keyof FrameEvents, Set<Listener>>();
  private readonly offs: (() => void)[] = [];
  private disposed = false;
  /** Torn down (`dispose`); `disposed` alone: frozen too (`freeze`), it draws nothing more. */
  private torn = false;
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
  /** #69 Part 1 (plan §3.6, ADR-0044): the 2D ↔ 3D view and its input in 3D. */
  private readonly view: ViewController;
  private readonly canvas: HTMLCanvasElement;
  private view3dInput: (() => void) | null = null;
  /** Where the 3D keyboard crosshair listens: the frame's key target (the line's slider). */
  private readonly keyTarget3d: HTMLElement | null;
  private readonly timeZone: string;
  /** The page's reduced-motion preference (VL-016): the 3D morph and the front's move cut. */
  private readonly reduced: () => boolean;
  /** The window the last zone table covers (#69 Part 1 §4.1), and whether it was UTC. */
  private zoneCover: { lo: number; hi: number; span: number } | null = null;
  private zoneUtc = true;

  constructor(
    canvas: HTMLCanvasElement,
    init: FrameInit,
    private readonly inner: EngineFrame,
    deps: Partial<Omit<ControllerDeps, 'emit'>> & {
      defer?: (cb: () => void) => void;
      requestFrame?: (cb: () => void) => number;
      cancelFrame?: (id: number) => void;
      /** #69 Part 1: the view controller's clock and the reduced-motion query (tests). */
      viewClock?: ViewClock;
      reducedMotion?: () => boolean;
      /** Whether the canvas is in the viewport; default `pageViewport()`. */
      viewport?: ViewportWatch;
    } = {},
  ) {
    this.canvas = canvas;
    this.timeZone = init.timeZone;
    this.keyTarget3d = init.keyTarget;
    this.reduced = deps.reducedMotion ?? reducedMotion;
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
    const clock: ViewClock = deps.viewClock ?? {
      now: () => performance.now(),
      frame: (cb) => {
        return requestAnimationFrame(cb);
      },
      cancel: (id) => {
        cancelAnimationFrame(id);
      },
    };
    this.view = new ViewController(
      {
        send: (r) => {
          if (!this.disposed) inner.setView3d(r);
        },
        emit: (s) => {
          this.emit('view3d', { available: true, view: s.view, p: s.p, style: s.style });
          // In 3D (and while morphing) the view controller has the pointer and the wheel.
          this.controller.suspend(s.p > 0 || s.view === '3d');
          this.listen3d(s.p >= 1);
        },
        stage: () => {
          const st = inner.stage();
          if (st === null || !(this.cssW > 0 && this.cssH > 0)) return null;
          return {
            css: { w: this.cssW, h: this.cssH },
            plot: st.plot,
            ...(st.boxDepth === undefined ? {} : { depth: st.boxDepth }),
          };
        },
        lanes: () => (this.data?.kind === 'series' ? Math.max(1, this.data.series.length) : 1),
      },
      {
        clock,
        reducedMotion: this.reduced,
      },
    );
    this.offs.push(
      (deps.viewport ?? pageViewport())(canvas, (inView) => {
        this.away = !inView;
        // Back in view mid-glide: the next animation frame writes the camera on screen.
        if (inView) this.animate();
      }),
      inner.onStage((s) => {
        if (s === null) this.controller.abortGesture();
        else this.controller.staged();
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
      if (view !== null) {
        this.zone(view.lo, view.hi);
        this.inner.setCamera({ view, value: c.valueView, band: c.bandHold });
      }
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

  /**
   * The zone table of the time axis (#69 Part 1 §4.1): the frame's zone over its window ± one span,
   * sent again when the window leaves what the last table covers or its span changes 2×. The
   * engine's zone is UTC until told otherwise, so a UTC table goes only to replace another.
   */
  private zone(lo: number, hi: number): void {
    const span = hi - lo;
    if (!(span > 0) || !Number.isFinite(lo)) return;
    const z = this.zoneCover;
    if (z !== null && lo >= z.lo && hi <= z.hi && span <= 2 * z.span && span >= z.span / 2) return;
    const pairs = windowZone(this.timeZone, lo, hi);
    this.zoneCover = { lo: lo - span, hi: hi + span, span };
    const utc = pairs.every(([, o]) => o === 0);
    if (utc && this.zoneUtc) return;
    this.zoneUtc = utc;
    this.inner.setZone(Float64Array.from(pairs.flat()));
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
    // Other colours move no mark: the hover stays, read again in them.
    const colours = this.spec !== null && sameButColours(this.spec, spec);
    this.spec = spec;
    this.controller.setSpec(spec);
    if (colours) this.overlayDirty = true;
    else this.controller.layoutChanged();
    this.flush();
    this.inner.setSpec(spec);
  }

  setData(data: FrameData): void {
    if (this.disposed) return;
    // Data during a 2D ↔ 3D morph is held to its end, then applied (T27-012).
    if (
      this.view.hold(() => {
        this.setData(data);
      })
    )
      return;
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
      line &&
      follow &&
      ((this.controller.followInPlace && !sameSeries(prev.series, data.series)) ||
        // A ranked set that changed (#543, T27-015): the set drawn before fades out.
        !sameKeys(prev.series, data.series));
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
    // Under reduced motion the waterfall's front changes at once (#69 Part 1, VL-016).
    this.inner.setSelection(sel, { cut: this.reduced() });
  }

  /** The host's emphasised series (#535): the same call, drawn by the worker from its layer. */
  setEmphasis(key: string | null): void {
    if (this.disposed) return;
    this.flush();
    this.inner.setEmphasis?.(key);
  }

  /** One dot on the crosshair (T27-016): the same call. */
  setOneDot(one: boolean): void {
    if (this.disposed) return;
    this.flush();
    this.inner.setOneDot?.(one);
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

  /** ADR-0044 (#69 Part 1 §3.6): the 3D view, morphing or cut (reduced motion cuts). */
  setView(view: '2d' | '3d', motion: 'morph' | 'cut'): void {
    if (this.disposed) return;
    this.view.set(view, motion);
  }

  /** The 3D look (owner decision 2026-11-30): the waterfall or the perspective floor. */
  setView3dStyle(style: 'waterfall' | 'perspective'): void {
    if (this.disposed) return;
    this.view.setStyle(style);
  }

  /**
   * The 3D input (plan §3.6): a left drag orbits; a Shift + left drag, a right or middle drag and
   * a two-finger drag (two touches, or a trackpad's two-finger scroll) pan (owner decision
   * 2026-12-01, T27 §4.3), as do Shift + the arrow keys; the wheel and a pinch dolly about the
   * pointer; a double-click restores the default pose (the pan with it). On while in 3D at rest.
   */
  private listen3d(on: boolean): void {
    if (on === (this.view3dInput !== null)) return;
    if (!on) {
      this.view3dInput?.();
      this.view3dInput = null;
      return;
    }
    const c = this.canvas;
    /** A drag: its last point, whether it pans, its pointer (`TWO_FINGERS`: two touches). */
    let drag: {
      x: number;
      y: number;
      pan: boolean;
      button: number;
      id: number;
      moved: number;
      hinted: boolean;
    } | null = null;
    /** The touches down on the canvas: two of them pan by their midpoint. */
    const touches = new Map<number, { x: number; y: number }>();
    /** The pointer at rest over the canvas (CSS px of the canvas), for the re-pick after a pan. */
    let rest: { x: number; y: number } | null = null;
    /** A trackpad's two-finger scroll pans until this time stamp (its gesture's later events). */
    let scrollPanUntil = -Infinity;
    const midpoint = (): { x: number; y: number } => {
      let x = 0;
      let y = 0;
      for (const t of touches.values()) {
        x += t.x;
        y += t.y;
      }
      return { x: x / touches.size, y: y / touches.size };
    };
    const capture = (id: number): void => {
      if ('setPointerCapture' in c) c.setPointerCapture(id);
    };
    // The pointer goes back at once on pointerup, pointercancel and close (the instant Close).
    const releaseOne = (id: number): void => {
      if (id >= 0 && 'hasPointerCapture' in c && c.hasPointerCapture(id)) {
        c.releasePointerCapture(id);
      }
    };
    const release = (): void => {
      releaseOne(drag?.id ?? -1);
      for (const id of touches.keys()) releaseOne(id);
    };
    const down = (e: PointerEvent): void => {
      if (e.pointerType === 'touch') {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touches.size >= 2) {
          // A second finger: the gesture becomes a two-finger pan by the touches' midpoint.
          const m = midpoint();
          drag = {
            ...m,
            pan: true,
            button: 0,
            id: TWO_FINGERS,
            moved: 0,
            hinted: drag?.hinted ?? false,
          };
          capture(e.pointerId);
          e.preventDefault();
          return;
        }
      }
      drag = {
        x: e.clientX,
        y: e.clientY,
        pan: e.button !== 0 || e.shiftKey,
        button: e.button,
        id: e.pointerId,
        moved: 0,
        hinted: false,
      };
      capture(e.pointerId);
      e.preventDefault();
    };
    // The 3D hover (owner decision 2026-11-30): the pointer at rest over the chart is an
    // Overlay record; the engine resolves it on the lanes as presented. Never a camera move.
    const hover = (x: number, y: number): void => {
      this.inner.setOverlay({ hover: { kind: 'pointer', x, y }, box: null });
    };
    const leave = (): void => {
      rest = null;
      this.inner.setOverlay({ hover: { kind: 'none' }, box: null });
      if (this.lastHover !== null) {
        this.lastHover = null;
        this.emit('hover', null);
      }
    };
    // After a pan the lanes moved under a pointer at rest (or the keyboard's marker): pick again.
    let keyAt: number | null = null;
    const repick = (): void => {
      if (keyAt !== null)
        this.inner.setOverlay({ hover: { kind: 'key', index: keyAt }, box: null });
      else if (rest !== null) hover(rest.x, rest.y);
    };
    const move = (e: PointerEvent): void => {
      if (drag === null) {
        const r = c.getBoundingClientRect();
        rest = { x: e.clientX - r.left, y: e.clientY - r.top };
        hover(rest.x, rest.y);
        return;
      }
      let at: { x: number; y: number };
      if (drag.id === TWO_FINGERS) {
        if (!touches.has(e.pointerId)) return;
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        at = midpoint();
      } else if (e.pointerId !== drag.id) return;
      else at = { x: e.clientX, y: e.clientY };
      const dx = at.x - drag.x;
      const dy = at.y - drag.y;
      drag.x = at.x;
      drag.y = at.y;
      drag.moved += Math.hypot(dx, dy);
      if (!drag.pan) this.view.orbit(dx, dy);
      else if (this.view.cameraFixed()) {
        // Once per drag, past the click slop.
        if (!drag.hinted && drag.moved > CLICK_SLOP_PX) {
          drag.hinted = true;
          this.emit('viewFixedHint', null);
        }
      } else if (this.view.pan(dx, dy)) c.dataset['gesture'] = 'pan3d';
      // A drag moves the camera: the hover is cleared until the pointer rests again.
      if (drag.moved > CLICK_SLOP_PX) leave();
    };
    const end = (): void => {
      release();
      drag = null;
      delete c.dataset['gesture'];
    };
    const up = (e: PointerEvent): void => {
      const d = drag;
      if (e.pointerType === 'touch') {
        touches.delete(e.pointerId);
        // A two-finger pan ends as a finger lifts; the other finger starts nothing.
        if (d?.id === TWO_FINGERS) {
          releaseOne(e.pointerId);
          if (touches.size < 2) end();
          return;
        }
      }
      if (d !== null && e.pointerId !== d.id) return;
      end();
      if (d === null || e.type !== 'pointerup') return;
      const r = c.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      if (d.moved > CLICK_SLOP_PX) {
        // A pan ends: the pointer, still over the lanes, picks again where it is.
        // (Off the canvas, the pointerleave that follows the release clears it again.)
        if (d.pan && e.pointerType !== 'touch') {
          rest = { x, y };
          hover(x, y);
        }
        return;
      }
      // A click (no drag) is a Select record, as in 2D: the engine picks on the lanes as it
      // presents them (owner direction; VIZ-085).
      if (d.button !== 0) return;
      this.inner.select(x, y);
    };
    const wheel = (e: WheelEvent): void => {
      // The waterfall's camera is fixed (owner decision 2026-11-30): the wheel and a pinch pass.
      if (this.view.cameraFixed()) return;
      e.preventDefault();
      // A trackpad's two-finger scroll pans (a sideways component, a fractional delta, or the
      // rest of such a gesture); a mouse notch and a pinch (Ctrl, as browsers send it) dolly.
      const scroll =
        !e.ctrlKey &&
        e.deltaMode === 0 &&
        (e.deltaX !== 0 || !Number.isInteger(e.deltaY) || e.timeStamp < scrollPanUntil);
      if (scroll) {
        scrollPanUntil = e.timeStamp + SCROLL_PAN_MS;
        if (this.view.pan(-e.deltaX, -e.deltaY)) repick();
        return;
      }
      const r = c.getBoundingClientRect();
      this.view.wheel(e.clientX - r.left, e.clientY - r.top, e.deltaY);
    };
    const dbl = (): void => {
      this.view.reset();
    };
    // The right drag pans: no browser menu on the canvas (only there).
    const menu = (e: Event): void => {
      e.preventDefault();
    };
    // The 3D keyboard crosshair (owner decision 2026-11-30): ←/→, Home and End step the time as
    // in 2D (an Overlay key index); ↑/↓ step the tooltip's rows (ChartFrame), Esc clears. With
    // Shift the arrows pan the view 5 % of the plot (owner decision 2026-12-01).
    const keyTarget = this.keyTarget3d ?? c;
    const key = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const step = e.shiftKey ? PAN_KEYS[e.key] : undefined;
      if (step !== undefined) {
        e.preventDefault();
        if (this.view.cameraFixed()) this.emit('viewFixedHint', null);
        else if (this.view.panStep(step[0], step[1])) repick();
        return;
      }
      const n = this.inner.stage()?.pickCount ?? 0;
      let next: number | null = null;
      if (e.key === 'ArrowRight') next = keyAt === null ? 0 : keyAt + 1;
      else if (e.key === 'ArrowLeft') next = keyAt === null ? n - 1 : keyAt - 1;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = n - 1;
      else if (e.key === 'Escape' && keyAt !== null) {
        keyAt = null;
        leave();
        e.preventDefault();
        return;
      } else return;
      if (n === 0) return;
      e.preventDefault();
      keyAt = Math.min(n - 1, Math.max(0, next));
      this.inner.setOverlay({ hover: { kind: 'key', index: keyAt }, box: null });
    };
    c.addEventListener('pointerdown', down);
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', wheel, { passive: false });
    c.addEventListener('dblclick', dbl);
    c.addEventListener('contextmenu', menu);
    c.addEventListener('pointerleave', leave);
    keyTarget.addEventListener('keydown', key);
    this.view3dInput = () => {
      // Off (3D left, or the Close froze the frame): a drag in progress lets the pointer go.
      end();
      touches.clear();
      c.removeEventListener('pointerleave', leave);
      keyTarget.removeEventListener('keydown', key);
      c.removeEventListener('pointerdown', down);
      c.removeEventListener('pointermove', move);
      c.removeEventListener('pointerup', up);
      c.removeEventListener('pointercancel', up);
      c.removeEventListener('wheel', wheel);
      c.removeEventListener('dblclick', dbl);
      c.removeEventListener('contextmenu', menu);
    };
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

  /**
   * Stops drawing at once (the 3D workspace's Close, owner decision 2026-12-01): the view's
   * animation frames, the 3D input and any tween stop, and nothing more reaches the engine frame;
   * the picture on the canvas stays until `dispose`, which tears it down.
   */
  freeze(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.view.dispose();
    this.view3dInput?.();
    this.view3dInput = null;
    if (this.animation !== null) this.cancelFrame(this.animation);
    this.animation = null;
    this.controller.suspend(true);
  }

  dispose(): void {
    if (this.torn) return;
    this.torn = true;
    this.clearLanding();
    this.disposed = true;
    this.view.dispose();
    this.view3dInput?.();
    this.view3dInput = null;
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
