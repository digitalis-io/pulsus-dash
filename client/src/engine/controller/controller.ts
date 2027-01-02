/**
 * The interim 2D camera controller (#93, T02 §4.6, ADR-0020), shared by both engines (plan #68
 * C2a2 §3.1, Part A §4.9 C1; ADR-0030): the Canvas 2D frame and `ControlledFrame` (engine frames)
 * drive one `FrameController` each, on the main thread where the DOM listeners are. Moved
 * unchanged from `Canvas2DFrame`: the base window, the drawn view and value view, the wheel and
 * press gestures, the held value-label band (T02-011 as amended, T02-021) and the commit rules.
 * It reads the geometry of the frame on screen through its `Stage` and tells the frame what
 * changed; windows and ranges it proposes go out as `brush` and `commit` events.
 *
 * Additions for engine frames (Canvas 2D never calls them): `committed`, the camera of the last
 * external input or emitted commit, and `abortGesture()`, which drops a gesture when the stage is
 * withdrawn and restores `committed`, emitting nothing.
 *
 * A bar chart (ADR-0028, ADR-0029) has no camera: its pointer events and its key target's keydown,
 * `focus` and `focusout` go to the `BarHooks`, and its wheel, gestures, double click and context
 * menu are ignored. A bar gauge (ADR-0047) is the same, except that its wheel goes to the hooks,
 * which scroll its rows.
 *
 * The range morph (`morph.ts`): `setTimeWindow(w, 'morph')` with no gesture tweens the drawn view
 * from the one on screen to `w`, and the auto value domain from the drawn one to the stage's
 * `autoDomain()`; `startValueMorph()` tweens the value domain alone (new data). The frame calls
 * `tick(now)` before each draw while `animating`. A gesture stops both where they are; a pin ends
 * the value tween. While the value domain tweens, `valueView` carries it and `valueMorphing` is
 * true: it is drawn as an auto axis, never committed as a pin.
 *
 * The refresh follow (`morph.ts` `FOLLOW`): `setTimeWindow(w, 'follow')` on a time chart (line,
 * bars, heatmap) stores `w` as the base window but holds the drawn view, with no layout change (the
 * hover stays). The frame reports its data with `followData()`; the view glides to the base window
 * once the data is in (or `FOLLOW_HOLD_MS` passed) and the user is not interacting (a gesture, the
 * pointer on the plot, the keyboard crosshair), else at the interaction's end. Until the next other
 * window change, every data is a follow's: the auto value domain eases to it, nothing is revealed.
 * A gesture that moves time drops a pending follow. While the follow's tweens run, `followMoving` is
 * true: the frame reports each frame in `drawn.glide` and holds its summary (ADR-0054).
 *
 * A stat follows too (its sparkline glides; its number counts, `canvas2d/statMotion.ts`): it has no
 * camera input, so only the pointer over its tile (`pointerenter` and `pointerleave` on the canvas's
 * parent, which holds the tile's inspect button over the canvas) holds it. A follow to the window
 * already set (a refresh of a fixed range) is `followInPlace`: no glide, the data eases in. When a
 * held follow is let go, the stage's `followed()` is told.
 */
import type { CommitEvent, FrameInit, PlotRect, TimeWindow, ValueRange, VisSpec } from '../api';
import {
  fx,
  fy,
  panBy,
  timeLimits,
  toWindow,
  valueLimits,
  zoomAbout,
  type Span,
} from '../canvas2d/camera';
import { brushSpan } from '../canvas2d/columns';
import { FOLLOW, FOLLOW_HOLD_MS, MORPH, RangeTween, SpanTween, type Timing } from './morph';
import {
  gestureScale,
  listen,
  rangeOf,
  sameRange,
  spanOf,
  type Changed,
  type Gesture,
  type Handler,
  type PressGesture,
  type WheelGesture,
} from '../canvas2d/gesture';
import {
  DRAG_MIN_PX,
  PAGE_WHEEL_LATCH_MS,
  pressKind,
  WHEEL_IDLE_MS,
  hasZoomModifier,
  timeWheelIntent,
  zoneOf,
  type Zone,
} from '../canvas2d/input';
import type { BarHooks, FrameDeps, Point, Stage, StageModel } from './stage';

const MIN_BRUSH_MS = 1_000;

/** The camera an engine frame's withdrawn gesture returns to (plan #68 C2a2 §3.1). */
interface Committed {
  window: TimeWindow | null;
  valueView: ValueRange | null;
  band: number | null;
}

export class FrameController {
  private spec: VisSpec | null = null;
  /** The base window: the last `setTimeWindow`, or the last committed view. */
  private window: TimeWindow | null = null;
  /** What is drawn, f64: `window` when idle, the gesture's preview otherwise. */
  private viewSpan: Span | null = null;
  /** The drawn value range: the spec's pin when idle, the preview otherwise; null = auto. */
  private valueRange: ValueRange | null = null;
  private gesture: Gesture | null = null;
  /** The held value-label band width (§4.2a); null = free. */
  private held: number | null = null;
  /** A right press in the plot awaits its `contextmenu`. */
  private rightPress = false;
  private rightTimer: number | null = null;
  private zone: Zone = null;
  private cssW = 0;
  private cssH = 0;
  private pointerAt: Point | null = null;
  /** The pointer has moved over the drawn chart since it came: the user works it (`interacting`). */
  private moved = false;
  /** The pointer enters in this very task: a move in it is how it came. */
  private enters = false;
  /** The next frame on screen looks for a pointer that rests over it (`staged`). */
  private looks = true;
  private keyAt: number | null = null;
  private listening = false;
  private disposed = false;
  private committed: Committed = { window: null, valueView: null, band: null };
  /** The range morph's time tween; null: none. */
  private morphX: SpanTween | null = null;
  /** The range morph's value tween (auto axis only); null: none. */
  private morphY: RangeTween | null = null;
  /** A follow waiting to glide: `ready` once its data is in or its hold timer ran; null: none. */
  private follow: { ready: boolean; timer: number } | null = null;
  /** The last window change was a follow: data is set as a refresh's (`followData`). */
  private following = false;
  /** That follow was to the window already set (a refresh of a fixed range). */
  private inPlace = false;
  /** The running tweens are a follow's (its glide or its value ease, ADR-0054). */
  private followMotion = false;
  /** A stat: the pointer is over its tile (the follow waits). */
  private overTile = false;
  /** Where a stat's tile hover is heard: the canvas's parent (the frame's host), else the canvas. */
  private readonly tileTarget: EventTarget;
  private readonly tileHandlers: readonly Handler[];
  private tileListening = false;
  private readonly canvasHandlers: readonly Handler[];
  /** The last press was a finger's. */
  private touched = false;
  /** In 3D (#69 Part 1): the view controller has the input. */
  private suspended = false;
  private readonly keyHandlers: readonly Handler[];

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly init: FrameInit,
    private readonly host: Stage,
    private readonly deps: FrameDeps,
    private readonly bar: BarHooks | null,
  ) {
    const active = { passive: false };
    this.canvasHandlers = [
      listen('pointerdown', this.onPointerDown.bind(this)),
      listen('pointerenter', this.onPointerEnter.bind(this)),
      listen('pointermove', this.onPointerMove.bind(this)),
      listen('pointerup', this.onPointerUp.bind(this)),
      listen('pointercancel', this.cancelPress.bind(this)),
      listen('lostpointercapture', this.cancelPress.bind(this)),
      listen('pointerleave', this.onPointerLeave.bind(this)),
      listen('click', this.onClick.bind(this)),
      listen('dblclick', this.onDoubleClick.bind(this)),
      listen('contextmenu', this.onContextMenu.bind(this)),
      listen('wheel', this.onWheel.bind(this), active),
      listen('gesturestart', this.onGestureStart.bind(this), active),
      listen('gesturechange', this.onGestureChange.bind(this), active),
      listen('gestureend', this.onGestureEnd.bind(this), active),
    ];
    this.keyHandlers = [
      listen('keydown', this.onKeyDown.bind(this)),
      listen('focus', this.onFocus.bind(this)),
      listen('focusout', this.onFocusOut.bind(this)),
    ];
    this.tileTarget = canvas.parentElement ?? canvas;
    this.tileHandlers = [
      listen('pointerenter', () => {
        this.overTile = true;
      }),
      listen('pointerleave', () => {
        this.overTile = false;
        this.releaseFollow();
      }),
    ];
  }

  get view(): Span | null {
    return this.viewSpan;
  }

  get valueView(): ValueRange | null {
    return this.valueRange;
  }

  /** The value view is the morph's tween of the auto domain, not a pin. */
  get valueMorphing(): boolean {
    return this.morphY !== null;
  }

  /** A time or value tween is running: the frame calls `tick` before each draw. */
  get animating(): boolean {
    return this.morphX !== null || this.morphY !== null;
  }

  /**
   * A refresh follow's motion runs (its glide or its value ease): the frame reports each frame in
   * `drawn.glide` and holds its summary until it ends (ADR-0054).
   */
  get followMoving(): boolean {
    return this.followMotion && this.animating;
  }

  /**
   * Moves the tweens to `now`: the drawn view and value view follow them. True while one still
   * runs (the frame draws again next frame).
   */
  tick(now: number): boolean {
    if (this.disposed) return false;
    const x = this.morphX;
    if (x !== null) {
      const a = x.at(now);
      this.viewSpan = a.span;
      if (a.done) this.morphX = null;
    }
    const y = this.morphY;
    if (y !== null) {
      const to = this.host.autoDomain?.() ?? null;
      if (to === null) {
        this.morphY = null;
        this.valueRange = null;
      } else {
        const a = y.at(now, to);
        this.valueRange = a.done ? null : a.range;
        if (a.done) this.morphY = null;
      }
    }
    if (!this.animating) this.followMotion = false;
    return this.animating;
  }

  /**
   * Tweens the auto value domain from the one on screen to the stage's `autoDomain()` (new data
   * for the range, the morph). Nothing under a pin, a gesture, or without a drawn domain.
   */
  startValueMorph(timing: Timing = MORPH): void {
    if (this.disposed || this.spec?.kind !== 'line' || rangeOf(this.spec) !== null) return;
    if (this.gesture !== null) return;
    if (this.morphY === null && this.valueRange !== null) return;
    const from = this.morphY !== null ? this.valueRange : (this.host.model()?.valueDomain ?? null);
    const to = this.host.autoDomain?.() ?? null;
    if (from === null || to === null || sameRange(from, to)) return;
    this.morphY = new RangeTween(from, timing);
    this.valueRange = from;
  }

  /**
   * New data for the frame. True when it is a follow's (the last window change was a follow): the
   * auto value domain eases to it and a pending follow may glide; the frame then keeps the hover
   * and draws no reveal. False: the frame handles it as before.
   */
  followData(): boolean {
    if (this.disposed || !this.following) return false;
    this.startValueMorph(FOLLOW);
    if (this.morphY !== null) this.followMotion = true;
    const f = this.follow;
    if (f !== null) {
      f.ready = true;
      this.releaseFollow();
    }
    return true;
  }

  /** The last follow was to the window already set (a fixed range's refresh): nothing glides. */
  get followInPlace(): boolean {
    return this.following && this.inPlace;
  }

  /** A follow waits to be let go (its data, its hold timer or the user's interaction). */
  get followHeld(): boolean {
    return this.follow !== null;
  }

  /** The base window: the last `setTimeWindow` or committed view (a follow's target). */
  get baseWindow(): TimeWindow | null {
    return this.window;
  }

  /** The end of the window the frame is set to: the view under a pan or zoom, else the base window's. */
  get setToMs(): number | null {
    const v = this.viewSpan;
    if (this.gesture?.changed.x === true && v !== null) return toWindow(v).toMs;
    return this.window?.toMs ?? null;
  }

  /** A time chart or a stat: the kinds a follow glides (the others cut). */
  private followable(): boolean {
    const k = this.spec?.kind;
    return k === 'line' || k === 'bars' || k === 'heatmap' || k === 'stat' || k === 'stateTimeline';
  }

  /**
   * The user is working the chart: a gesture, the pointer that moved on the plot, the keyboard crosshair or mark, or
   * the pointer over a stat's tile.
   */
  private interacting(): boolean {
    return (
      this.gesture !== null ||
      (this.pointerAt !== null && this.moved) ||
      this.keyAt !== null ||
      this.overTile ||
      this.host.focused?.() === true
    );
  }

  /** A ready follow glides from the view on screen to the base window, unless the user interacts. */
  releaseFollow(): void {
    const f = this.follow;
    if (f === null || !f.ready || this.interacting() || this.disposed) return;
    this.deps.clearTimer(f.timer);
    this.follow = null;
    const w = this.window;
    const from = this.viewSpan;
    if (w === null || from === null) return;
    const to = spanOf(w);
    this.morphX = SpanTween.of(from, to, FOLLOW);
    if (this.morphX === null) this.viewSpan = to;
    else this.followMotion = true;
    this.host.followed?.();
    this.host.redraw();
  }

  /** A pending follow is dropped (a window change of another kind, a gesture that moved time). */
  private dropFollow(): void {
    if (this.follow !== null) this.deps.clearTimer(this.follow.timer);
    this.follow = null;
  }

  /** No data came within the hold: the follow glides anyway (the old data stays drawn). */
  private followTimeout(): void {
    const f = this.follow;
    if (f === null) return;
    f.ready = true;
    this.releaseFollow();
  }

  /** A gesture takes the camera: the tweens stop where they are (the value back to auto). */
  private stopMorph(): void {
    this.followMotion = false;
    this.morphX = null;
    if (this.morphY !== null) {
      this.morphY = null;
      this.valueRange = null;
    }
  }

  get bandHold(): number | null {
    return this.held;
  }

  get pointer(): Point | null {
    return this.pointerAt;
  }

  get keyIndex(): number | null {
    return this.keyAt;
  }

  /** The box zoom's band while a moved box press runs. */
  box(): { x0: number; x: number } | null {
    const g = this.gesture;
    return g?.kind === 'press' && g.press === 'box' && g.moved ? { x0: g.x0, x: g.x } : null;
  }

  setSpec(spec: VisSpec): void {
    if (this.disposed) return;
    const prev = this.spec;
    const next = rangeOf(spec);
    const relayout =
      prev !== null &&
      (prev.kind !== spec.kind || JSON.stringify(prev.unit) !== JSON.stringify(spec.unit));
    // A kind or unit change, or a pin cleared (Reset Y axis, the fit commit), releases the band.
    if (relayout || (rangeOf(prev) !== null && next === null)) this.held = null;
    this.spec = spec;
    // A pin (or another kind) ends a value tween; otherwise the tween keeps the value view.
    if (next !== null || spec.kind !== 'line') this.morphY = null;
    if (this.gesture?.changed.y !== true && this.morphY === null) this.valueRange = next;
    this.committed = { window: this.committed.window, valueView: next, band: this.held };
    this.syncListeners();
  }

  /**
   * True: the frame redraws as for any layout input (`layoutChanged`). `morph`: a line chart's
   * view tweens from the one on screen to `w` (the range morph) instead of cutting to it.
   * `follow`: a time chart holds its view and glides to `w` once its data is in (false: no layout
   * change).
   */
  setTimeWindow(w: TimeWindow, motion: 'morph' | 'cut' | 'follow' = 'cut'): boolean {
    if (this.disposed) return false;
    const win = { fromMs: w.fromMs, toMs: w.toMs };
    const g = this.gesture;
    const follow = motion === 'follow' && this.viewSpan !== null && this.followable();
    const base = this.window;
    this.following = follow;
    this.inPlace = follow && base !== null && base.fromMs === win.fromMs && base.toMs === win.toMs;
    if (!follow) {
      this.dropFollow();
      this.followMotion = false;
    }
    if (g?.changed.x === true) {
      // The user's move wins at the commit, which compares the preview with this new base.
      this.window = win;
      this.setCommittedWindow(win);
      return false;
    }
    if (this.isBar()) {
      // A bar chart has no time axis: the window is stored, nothing is redrawn (ADR-0028).
      this.window = win;
      this.viewSpan = spanOf(win);
      this.setCommittedWindow(win);
      return false;
    }
    if (follow) {
      // The view stays until the data is in; the hover and the band stay with it.
      this.window = win;
      this.setCommittedWindow(win);
      this.follow ??= {
        ready: false,
        timer: this.deps.setTimer(() => {
          this.followTimeout();
        }, FOLLOW_HOLD_MS),
      };
      return false;
    }
    if (g === null && (base === null || base.fromMs !== win.fromMs || base.toMs !== win.toMs)) {
      this.held = null;
    }
    this.window = win;
    const target = spanOf(win);
    const from = this.viewSpan;
    const morphs = this.spec?.kind === 'line' || this.spec?.kind === 'stateTimeline';
    if (motion === 'morph' && g === null && from !== null && morphs) {
      this.morphX = SpanTween.of(from, target);
      if (this.morphX === null) this.viewSpan = target;
      // A state timeline has no value axis: the time tween only.
      if (this.spec?.kind === 'line') this.startValueMorph();
    } else {
      this.morphX = null;
      this.viewSpan = target;
    }
    this.setCommittedWindow(win);
    return true;
  }

  resize(cssWidth: number, cssHeight: number): void {
    if (this.disposed) return;
    if (cssWidth !== this.cssW || cssHeight !== this.cssH) this.held = null;
    this.cssW = cssWidth;
    this.cssH = cssHeight;
  }

  /** A stored input changed: the frame redraws and the hover is cleared. */
  layoutChanged(): void {
    if (this.disposed) return;
    this.pointerAt = null;
    this.looks = !this.moved;
    this.keyAt = null;
    this.bar?.clearMark();
    this.host.clearHover();
    this.host.redraw();
  }

  /**
   * The stage was withdrawn (plan #68 C2a2 §3.2): a running gesture is dropped without a commit
   * or brush, and the committed camera is restored.
   */
  abortGesture(): void {
    const g = this.gesture;
    if (g === null || this.disposed) return;
    if (g.kind === 'wheel') {
      this.deps.clearTimer(g.timer);
    } else {
      const target: { releasePointerCapture?: (id: number) => void } = this.canvas;
      try {
        target.releasePointerCapture?.(g.pointerId);
      } catch {
        // The capture was best effort.
      }
      this.clearRightPress();
    }
    this.gesture = null;
    delete this.canvas.dataset['gesture'];
    const c = this.committed;
    this.viewSpan = c.window === null ? null : spanOf(c.window);
    this.valueRange = c.valueView;
    this.held = c.band;
    this.host.redraw();
    this.releaseFollow();
  }

  dispose(): void {
    if (this.disposed) return;
    // No commit after dispose: the gesture and its timers are dropped.
    if (this.gesture?.kind === 'wheel') this.deps.clearTimer(this.gesture.timer);
    this.gesture = null;
    this.dropFollow();
    this.clearRightPress();
    this.bar?.dispose();
    this.setListening(false);
    this.setTileListening(false);
    this.disposed = true;
  }

  private setCommittedWindow(win: TimeWindow): void {
    this.committed = { window: win, valueView: this.committed.valueView, band: this.held };
  }

  private syncListeners(): void {
    // A geomap's input is its scene's (ADR-0027): this time camera does not listen there.
    this.setListening(
      this.spec !== null && this.spec.kind !== 'stat' && this.spec.kind !== 'geomap',
    );
    this.setTileListening(this.spec?.kind === 'stat');
  }

  /** A stat hears only the pointer entering and leaving its tile (the refresh follow waits). */
  private setTileListening(on: boolean): void {
    if (on === this.tileListening) return;
    this.tileListening = on;
    if (!on) this.overTile = false;
    for (const [type, fn] of this.tileHandlers) {
      if (on) this.tileTarget.addEventListener(type, fn);
      else this.tileTarget.removeEventListener(type, fn);
    }
  }

  /**
   * #69 Part 1 (plan §3.6): while the frame is in 3D the view controller takes the pointer and the
   * wheel; this time camera stops listening (a gesture in progress is dropped without a commit).
   */
  suspend(on: boolean): void {
    if (on === this.suspended) return;
    this.suspended = on;
    if (on) {
      this.abortGesture();
      this.setListening(false);
      // Its leaving is not heard from here on.
      this.pointerAt = null;
      this.moved = false;
      this.looks = false;
      this.setZone(null);
      this.host.hover();
      this.releaseFollow();
    } else {
      this.setListening(
        this.spec !== null && this.spec.kind !== 'stat' && this.spec.kind !== 'geomap',
      );
    }
  }

  private setListening(on: boolean): void {
    if (this.suspended) on = false;
    if (on === this.listening) return;
    this.listening = on;
    for (const [type, fn, opts] of this.canvasHandlers) {
      if (on) this.canvas.addEventListener(type, fn, opts);
      else this.canvas.removeEventListener(type, fn);
    }
    const target = this.init.keyTarget;
    if (target === null) return;
    for (const [type, fn] of this.keyHandlers) {
      if (on) target.addEventListener(type, fn);
      else target.removeEventListener(type, fn);
    }
  }

  // Camera (#93, plan §4.2).

  /** The plot and kind when the camera can act (a drawn, non-empty plot and a window). */
  private stage(): { plot: PlotRect; spec: VisSpec; model: StageModel; view: Span } | null {
    const model = this.host.model();
    const spec = this.spec;
    const view = this.viewSpan;
    if (model === null || spec === null || view === null) return null;
    const plot = model.plot;
    if (!(plot.width > 0) || !(plot.height > 0)) return null;
    return { plot, spec, model, view };
  }

  private zoneAt(p: Point): Zone {
    const s = this.stage();
    return s === null ? null : zoneOf(p, s.plot, s.spec.kind);
  }

  /** A preview step moved the view: hold the band of the frame on screen and redraw. */
  private previewed(): void {
    this.held ??= this.host.model()?.labelW ?? null;
    this.host.redraw();
    this.host.hover();
  }

  /** Time pans of a view narrower than the minimum span move whole ms (F1: the preview's span). */
  private timeStep(v: Span, plot: PlotRect): number {
    return v.hi - v.lo < timeLimits(plot.width).minSpan ? 1 : 0;
  }

  private setView(next: Span, changed: Changed): void {
    this.stopMorph();
    // The user moves time: the gesture's commit decides the window.
    this.dropFollow();
    if (next === this.viewSpan) return;
    this.viewSpan = next;
    changed.x = true;
    this.previewed();
  }

  private setValueView(next: Span, changed: Changed): void {
    this.stopMorph();
    const cur = this.valueRange;
    if (cur !== null && next.lo === cur.min && next.hi === cur.max) return;
    this.valueRange = { min: next.lo, max: next.hi };
    changed.y = true;
    this.previewed();
  }

  /** Zooms time (`x`) and values (`y`) about `p`; values only on line and bars. */
  private zoomAt(changed: Changed, p: Point, x: boolean, y: boolean, k: number) {
    const s = this.stage();
    if (s === null) return;
    if (x) this.setView(zoomAbout(s.view, fx(s.plot, p.x), k, timeLimits(s.plot.width)), changed);
    const base = this.valueRange ?? s.model.valueDomain;
    if (y && base !== null && (s.spec.kind === 'line' || s.spec.kind === 'bars')) {
      const f = fy(s.plot, p.y);
      const anchor = base.min + f * (base.max - base.min);
      const next = zoomAbout({ lo: base.min, hi: base.max }, f, k, valueLimits(anchor));
      this.setValueView(next, changed);
    }
  }

  /** Starts a wheel gesture or continues it: the anchor moves to `p`; the idle timer is re-armed. */
  private wheelGesture(p: Point): WheelGesture {
    let g = this.gesture;
    if (g?.kind !== 'wheel') {
      this.stopMorph();
      g = {
        kind: 'wheel',
        timer: -1,
        x: p.x,
        y: p.y,
        changed: { x: false, y: false },
        scale: null,
      };
      this.gesture = g;
      this.keyAt = null;
    }
    g.x = p.x;
    g.y = p.y;
    this.deps.clearTimer(g.timer);
    g.timer = this.deps.setTimer(() => {
      this.endWheel();
    }, WHEEL_IDLE_MS);
    // The pointer stays: hover follows it on every preview frame.
    this.pointerAt = this.zoneAt(p) === 'plot' ? p : null;
    this.moved = true;
    this.host.hover();
    return g;
  }

  private endWheel(): void {
    const g = this.gesture;
    if (g?.kind !== 'wheel' || this.disposed) return;
    this.deps.clearTimer(g.timer);
    this.gesture = null;
    this.commit(g.changed, 'wheel');
    this.releaseFollow();
  }

  /**
   * The commit rules (§4.2a): only the axes the gesture moved, only when they differ from the
   * base window and the spec's pin. The frame then adopts the whole-ms view as its base.
   */
  private commit(changed: Changed, gesture: CommitEvent['gesture']): void {
    delete this.canvas.dataset['gesture'];
    let window: TimeWindow | null = null;
    const v = this.viewSpan;
    if (changed.x && v !== null) {
      const w = toWindow(v);
      const base = this.window;
      if (base === null || base.fromMs !== w.fromMs || base.toMs !== w.toMs) window = w;
      this.window = w;
      this.viewSpan = spanOf(w);
    }
    const vv = this.valueRange;
    const value = changed.y && vv !== null && !sameRange(vv, rangeOf(this.spec)) ? vv : null;
    // The same view and held band: a redraw with whole-ms ends, no layout change.
    this.host.redraw();
    if (window !== null || value !== null) {
      this.committed = {
        window: this.window,
        valueView: value ?? this.committed.valueView,
        band: this.held,
      };
      this.deps.emit('commit', { window, value, gesture });
    }
  }

  /** A bar chart or a bar gauge (ADR-0028, ADR-0047): no camera, the bar hooks instead. */
  private isBar(): boolean {
    // A histogram's input is the frame's too (ADR-0045): no camera on a kind without time.
    return (
      this.spec?.kind === 'barchart' ||
      this.spec?.kind === 'bargauge' ||
      this.spec?.kind === 'histogram'
    );
  }

  private onWheel(e: WheelEvent): void {
    if (this.isBar()) {
      // A bar gauge scrolls its rows; a bar chart leaves the wheel to the page.
      if (this.bar?.wheel?.(e) === true) e.preventDefault();
      return;
    }
    const g = this.gesture;
    if (g?.kind === 'press') {
      // A wheel during a press is consumed and ignored.
      e.preventDefault();
      return;
    }
    const s = this.stage();
    if (s === null) return;
    const p = this.local(e);
    if (zoneOf(p, s.plot, s.spec.kind) !== 'plot') return;
    // Before the modifier gate: those wheels carry `ctrl`, not the zoom modifier.
    if (g !== null && g.scale !== null && e.ctrlKey) {
      // Safari sends `ctrl` wheels alongside its gesture events: the gesture drives the zoom.
      e.preventDefault();
      return;
    }
    // A plain wheel is the page's: untouched, and the chart shows how to zoom (§4.1).
    if (!hasZoomModifier(e)) {
      this.deps.emit('wheelHint', null);
      return;
    }
    // A page scroll already in progress keeps scrolling over a plot (§4.4, A.10), also while this
    // chart's own wheel gesture is pending (code review r1).
    if (e.timeStamp - this.deps.wheelLatch.lastPageWheel() < PAGE_WHEEL_LATCH_MS) return;
    const intent = timeWheelIntent(e, s.plot);
    if (intent === null) return;
    e.preventDefault();
    const w = this.wheelGesture(p);
    if (intent.kind === 'zoom') {
      this.zoomAt(w.changed, p, intent.x, intent.y, intent.factor);
      return;
    }
    const L = timeLimits(s.plot.width);
    this.setView(panBy(s.view, intent.fraction, L, this.timeStep(s.view, s.plot)), w.changed);
  }

  private onGestureStart(e: Event): void {
    if (this.isBar() || this.gesture?.kind === 'press') return;
    const p = this.local(e as unknown as MouseEvent);
    if (this.zoneAt(p) !== 'plot') return;
    e.preventDefault();
    this.wheelGesture(p).scale = gestureScale(e);
  }

  private onGestureChange(e: Event): void {
    const g = this.gesture;
    if (g?.kind !== 'wheel' || g.scale === null) return;
    e.preventDefault();
    const scale = gestureScale(e);
    const factor = g.scale / scale;
    const p = this.local(e as unknown as MouseEvent);
    this.wheelGesture(p).scale = scale;
    if (Number.isFinite(factor) && factor > 0) this.zoomAt(g.changed, p, true, false, factor);
  }

  private onGestureEnd(e: Event): void {
    const g = this.gesture;
    if (g?.kind !== 'wheel' || g.scale === null) return;
    e.preventDefault();
    g.scale = null;
  }

  // Pointer and keys.

  private local(e: MouseEvent): Point {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private setZone(z: Zone): void {
    this.zone = z;
    if (z === null) delete this.canvas.dataset['zone'];
    else this.canvas.dataset['zone'] = z;
  }

  /** The chart came under a pointer that may not move again, as its cover went. A finger only presses. */
  private onPointerEnter(e: PointerEvent): void {
    this.enters = true;
    this.deps.setTimer(() => {
      this.enters = false;
    }, 0);
    if (e.pointerType !== 'touch') this.restAt(this.local(e));
  }

  private restAt(p: Point | null): void {
    if (p === null || this.isBar() || this.pointerAt !== null) return;
    if (this.gesture !== null || this.keyAt !== null || this.stage() === null) return;
    const zone = this.zoneAt(p);
    this.setZone(zone);
    if (zone !== 'plot') return;
    this.pointerAt = p;
    this.host.hover();
  }

  /** There is a frame on screen now: a pointer that has rested over it since before hovers it. */
  staged(): void {
    if (!this.looks || !this.listening || this.stage() === null) return;
    // Once for a layout: to look for it lays the page out.
    this.looks = false;
    this.restAt(
      this.deps.pointerOn(this.canvas, () => {
        if (!this.disposed && this.pointerAt !== null) this.onPointerLeave();
      }),
    );
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.local(e);
    if (this.isBar()) {
      this.bar?.move(e, p);
      return;
    }
    const g = this.gesture;
    if (g?.kind === 'press') {
      if (e.pointerId === g.pointerId) this.pressMove(g, p);
      return;
    }
    // A browser may tell of a pointer again where it is. One that moved onto the chart enters and moves in one
    // task, and the page's first has no movement either.
    const rest = this.pointerAt;
    const isStill =
      e.movementX === 0 && e.movementY === 0 && !this.enters && rest?.x === p.x && rest.y === p.y;
    if (this.stage() !== null && !isStill) this.moved = true;
    const zone = this.zoneAt(p);
    if (zone !== this.zone) this.setZone(zone);
    this.keyAt = null;
    this.pointerAt = zone === 'plot' ? p : null;
    this.host.hover();
    if (this.pointerAt === null) this.releaseFollow();
  }

  private pressMove(g: PressGesture, p: Point): void {
    g.x = p.x;
    g.y = p.y;
    g.travel = Math.max(g.travel, Math.hypot(p.x - g.x0, p.y - g.y0));
    if (!g.moved) {
      const d = g.press === 'pan-y' ? Math.abs(p.y - g.y0) : Math.abs(p.x - g.x0);
      if (d < DRAG_MIN_PX) return;
      g.moved = true;
    }
    const s = this.stage();
    if (s === null) return;
    switch (g.press) {
      case 'box':
        this.host.boxChanged();
        return;
      case 'pan': {
        // The content follows the pointer.
        const L = timeLimits(s.plot.width);
        const step = this.timeStep(g.view0, s.plot);
        this.setView(panBy(g.view0, -(p.x - g.x0) / s.plot.width, L, step), g.changed);
        return;
      }
      case 'pan-y': {
        const base = g.value0 ?? g.domain0;
        if (base === null) return;
        const mid = (base.min + base.max) / 2;
        const next = panBy(
          { lo: base.min, hi: base.max },
          (p.y - g.y0) / s.plot.height,
          valueLimits(mid),
        );
        this.setValueView(next, g.changed);
        return;
      }
    }
  }

  private onPointerLeave(): void {
    if (this.isBar()) {
      this.bar?.leave();
      return;
    }
    this.moved = false;
    this.pointerAt = null;
    this.setZone(null);
    if (this.gesture === null && this.held !== null) {
      // The pointer left the chart: the band re-measures and full labels return.
      this.held = null;
      this.host.redraw();
    }
    this.host.hover();
    this.releaseFollow();
  }

  private onPointerDown(e: PointerEvent): void {
    this.touched = e.pointerType === 'touch';
    if (this.isBar()) {
      if (this.bar?.down(e, this.local(e)) === true) this.capture(e.pointerId);
      return;
    }
    this.clearRightPress();
    const s = this.stage();
    if (s === null) return;
    const p = this.local(e);
    const zone = zoneOf(p, s.plot, s.spec.kind);
    if (e.button === 2 && zone === 'plot') this.rightPress = true;
    const press = pressKind(e, zone);
    if (press === null || this.gesture?.kind === 'press') return;
    if (press === 'pan-y' && s.model.valueDomain === null) return;
    // A pending wheel move commits before the press starts.
    if (this.gesture?.kind === 'wheel') this.endWheel();
    e.preventDefault();
    this.capture(e.pointerId);
    this.stopMorph();
    this.gesture = {
      kind: 'press',
      press,
      zone,
      pointerId: e.pointerId,
      x0: p.x,
      y0: p.y,
      x: p.x,
      y: p.y,
      moved: false,
      click:
        e.button === 0 && zone === 'plot' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey,
      travel: 0,
      view0: this.viewSpan ?? s.view,
      value0: this.valueRange,
      domain0: s.model.valueDomain,
      changed: { x: false, y: false },
    };
    this.canvas.dataset['gesture'] =
      press === 'box' ? 'box' : press === 'pan-y' ? 'axis-y' : zone === 'x-axis' ? 'axis-x' : 'pan';
    this.keyAt = null;
    this.pointerAt = null;
    this.host.hover();
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.isBar()) {
      this.bar?.up(e, this.local(e));
      return;
    }
    if (this.rightPress) this.armRightClear();
    const g = this.gesture;
    if (g?.kind !== 'press' || e.pointerId !== g.pointerId) return;
    this.gesture = null;
    delete this.canvas.dataset['gesture'];
    this.host.boxChanged();
    // A press that did not move time lets a pending follow glide.
    this.releaseFollow();
    if (!g.moved) {
      const p = this.local(e);
      const travel = Math.max(g.travel, Math.hypot(p.x - g.x0, p.y - g.y0));
      // T25-005: a click selects the mark under it (null: an empty click).
      if (g.click && travel < DRAG_MIN_PX) this.host.select(p);
      return;
    }
    if (g.press === 'box') {
      this.boxZoom(g.x0, this.local(e).x);
      return;
    }
    this.commit(g.changed, g.zone === 'plot' ? 'pan' : 'axis');
  }

  private capture(pointerId: number): void {
    // Not every environment implements pointer capture (jsdom does not).
    const target: { setPointerCapture?: (id: number) => void } = this.canvas;
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Capture is best effort: a drag that leaves the canvas still ends on pointerup or cancel.
    }
  }

  /** The box zoom: the dragged span, snapped to whole bars or a unit of time (≥ 1 s). */
  private boxZoom(x0: number, x: number): void {
    const plot = this.host.model()?.plot;
    const w = this.window;
    if (plot === undefined || w === null || Math.abs(x - x0) < DRAG_MIN_PX) return;
    const span = w.toMs - w.fromMs;
    const at = (px: number): number =>
      Math.min(w.toMs, Math.max(w.fromMs, w.fromMs + ((px - plot.x) / plot.width) * span));
    const step = this.spec?.kind === 'bars' ? this.spec.stepMs : undefined;
    const [a, b] = [at(Math.min(x0, x)), at(Math.max(x0, x))];
    const { fromMs, toMs } = brushSpan(a, b, w, plot.width, step);
    if (toMs - fromMs >= MIN_BRUSH_MS) this.deps.emit('brush', { fromMs, toMs, gesture: 'drag' });
  }

  /** Escape, `pointercancel`, `lostpointercapture`: the press ends; view, value and band restored. */
  private cancelPress(): boolean {
    this.bar?.cancel();
    const g = this.gesture;
    if (g?.kind !== 'press') return false;
    this.gesture = null;
    delete this.canvas.dataset['gesture'];
    if (g.moved) {
      this.viewSpan = this.window === null ? null : spanOf(this.window);
      this.valueRange = g.value0;
      // The camera move is undone: the band re-measures and full labels return.
      this.held = null;
      this.host.redraw();
    }
    this.host.boxChanged();
    this.releaseFollow();
    return true;
  }

  private onContextMenu(e: Event): void {
    if (!this.rightPress) return;
    // No browser menu for a right drag or right click on the plot (amended acceptance 4).
    e.preventDefault();
    this.clearRightPress();
  }

  /** `rightPress` lasts until a 0 ms timer after its `pointerup` (the Windows event order). */
  private armRightClear(): void {
    if (this.rightTimer !== null) this.deps.clearTimer(this.rightTimer);
    this.rightTimer = this.deps.setTimer(() => {
      this.rightTimer = null;
      this.rightPress = false;
    }, 0);
  }

  private clearRightPress(): void {
    this.rightPress = false;
    if (this.rightTimer !== null) this.deps.clearTimer(this.rightTimer);
    this.rightTimer = null;
  }

  /**
   * A finger's tap selects what is under it (#871). Its press is the page's, to scroll by, and the browser tells
   * the two apart: only a tap ends in a click. A mouse's click has selected at its release.
   */
  private onClick(e: MouseEvent): void {
    if (this.isBar() || !this.touched) return;
    const p = this.local(e);
    if (this.zoneAt(p) === 'plot') this.host.select(p);
  }

  private onDoubleClick(e: MouseEvent): void {
    if (this.isBar()) return;
    const w = this.window;
    const zone = this.zoneAt(this.local(e));
    if (w === null) return;
    if (zone === 'plot') {
      const width = w.toMs - w.fromMs;
      const fromMs = w.fromMs - Math.floor(width / 2);
      this.deps.emit('brush', { fromMs, toMs: fromMs + 2 * width, gesture: 'zoomOut' });
      return;
    }
    if (zone !== 'y-axis' || (this.valueRange === null && rangeOf(this.spec) === null)) return;
    // The value axis back to auto (INT-008).
    this.valueRange = null;
    this.host.redraw();
    this.committed = { window: this.window, valueView: null, band: this.held };
    this.deps.emit('commit', { window: null, value: 'auto', gesture: 'fit' });
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (this.isBar()) {
      this.bar?.key(e);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // A frame's own marks (the state timeline, T21-005) take their keys first.
    if (this.host.key?.(e) === true) {
      this.releaseFollow();
      return;
    }
    const n = this.host.model()?.pickCount ?? 0;
    const i = this.keyAt;
    let next: number | null | undefined;
    switch (e.key) {
      case 'ArrowRight':
        next = i === null ? 0 : i + 1;
        break;
      case 'ArrowLeft':
        next = i === null ? n - 1 : i - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = n - 1;
        break;
      case 'PageUp':
        next = i === null ? undefined : i + 10;
        break;
      case 'PageDown':
        next = i === null ? undefined : i - 10;
        break;
      case 'Escape': {
        const pressing = this.cancelPress();
        if (i === null && !pressing) return;
        e.preventDefault();
        if (i !== null) {
          this.keyAt = null;
          this.host.hover();
          this.releaseFollow();
        }
        return;
      }
      default:
        return;
    }
    if (next === undefined || n === 0) return;
    e.preventDefault();
    this.keyAt = Math.min(n - 1, Math.max(0, next));
    this.pointerAt = null;
    this.host.hover();
  }

  private onFocus(): void {
    if (this.isBar()) this.bar?.focus();
  }

  private onFocusOut(): void {
    if (this.isBar()) {
      this.bar?.blur();
      return;
    }
    this.host.blur?.();
    if (this.keyAt !== null) {
      this.keyAt = null;
      this.host.hover();
    }
    this.releaseFollow();
  }
}
