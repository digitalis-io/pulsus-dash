/**
 * The routing engine (plan #68 C1 §3.4, §4.1, §4.3; D-ROUTE; #69 Part 1 §3.5): one routing frame
 * per ChartFrame, bound to a backend when its first spec arrives. A frame whose kind is in
 * `ENGINE_KINDS` goes to the WASM engine once it has booted (status 1 or 2: the canvas is
 * transferred); any other kind, or a failed boot, goes to Canvas 2D on the same canvas.
 *
 * | From | Spec becomes | Then |
 * |---|---|---|
 * | engine | an engine kind | same canvas; `spec` posted |
 * | engine | a kind not in the set | Canvas 2D on a fresh canvas (the kind swap, no notice) |
 * | Canvas 2D | an engine kind, `gpuUsable()` | the **rebind** to the engine on a fresh canvas |
 * | Canvas 2D | an engine kind, not usable | Canvas 2D (the fallback) |
 * | any | `failed` | Canvas 2D with the notice; never the engine again for this frame |
 *
 * The rebind creates a canvas with ChartFrame's class, role and label, retires the current one
 * (ChartFrame's own is hidden, one this frame created is removed: at most one retired canvas),
 * disposes the Canvas 2D frame, emits `hover: null` once, and replays the spec, data, window,
 * theme, events, selection, size and the 2D view into the engine frame. No notice; the first
 * `drawn` is the engine's. Each frame also subscribes once to the boot: at its settle it reads the
 * latest spec and rebinds when that is an engine kind on Canvas 2D and the GPU is usable; a frame
 * disposed by then does nothing, and a failed boot leaves Canvas 2D (the session is marked).
 *
 * The routing frame keeps the frame's latest state (spec, data, window, theme, events, selection,
 * size, view) and its listeners, so it can replay them into a backend at bind, after a fallback
 * and after an engine restart. A fallback or restart needs a fresh `<canvas>` (a transferred one
 * has no 2D context, and is committed to its worker). A notice tells the user of a fallback.
 * Dispose removes what this frame created; ChartFrame removes its own canvas. Every bind reports
 * the frame's `view3d` (ADR-0044): available on the engine, not on Canvas 2D.
 */
import { t } from '../i18n/t';
import { faultOf, installFaults, type FaultSite } from './faults';
import type {
  CameraKey,
  ChartEngine,
  ChartFrame,
  EventMarker,
  FrameData,
  FrameEvents,
  FrameInit,
  FrameSelection,
  ThemeName,
  TimeMotion,
  TimeWindow,
  VisSpec,
} from './api';
import type { BoxEngine, BoxEngineFrame } from './boxes';
import { ControlledFrame } from './controlled';
import { sessionFailed } from './failFlag';
import { engineReason } from './reason';
import styles from './route.module.css';
import { engineFlagCanvas2d } from './select';
import type { EngineFrame } from './wasm/frame';
import type { VisKind } from './api';

/** The kinds the engine draws (plan §3.5); each part of #69 adds its kinds, 2D and 3D together. */
export const ENGINE_KINDS: ReadonlySet<VisKind> = new Set<VisKind>(['line']);

/**
 * The WASM engine as the routing frames use it (`wasm/engine.ts`). `onFail` reasons: `surface`
 * and `readback` (this frame falls back), `restart` (the engine restarted: bind again on a fresh
 * canvas), `trap` (the engine is gone for the session: every frame falls back).
 */
export interface WasmBackend {
  readonly tier: 't1' | 't2';
  /**
   * #611: `cb` runs once when the backend becomes terminal, whether or not a frame is mounted
   * (at once when it already is), so later frames go to Canvas 2D.
   */
  onDead?(cb: () => void): void;
  createFrame(
    canvas: OffscreenCanvas,
    init: FrameInit,
    onFail: (reason: string) => void,
  ): EngineFrame & Partial<BoxEngineFrame>;
}

/**
 * Every `FrameEvents` key, forwarded from the bound frame (a `Record`, so a new event cannot be
 * left out: `mark` and `pick` were, plan #68 C2a1).
 */
const FORWARDED: Readonly<Record<keyof FrameEvents, true>> = {
  hover: true,
  brush: true,
  select: true,
  a11y: true,
  drawn: true,
  commit: true,
  mark: true,
  pick: true,
  geoCommit: true,
  geoBrush: true,
  geoMarks: true,
  wheelHint: true,
  viewFixedHint: true,
  view3d: true,
};
const EVENTS = Object.keys(FORWARDED) as (keyof FrameEvents)[];

type Listener = (ev: never) => void;

/** The route site's faults (fault builds only; a release build drops this block). */
let faults: FaultSite | null = null;
if (import.meta.env.VITE_ENGINE_FAULTS === '1') {
  faults = installFaults(
    '__pulsus_engine_fault__:route',
    faultOf(typeof location === 'undefined' ? '' : location.search),
  );
}

interface State {
  view: '2d' | '3d';
  spec?: VisSpec;
  data?: FrameData;
  window?: TimeWindow;
  theme?: ThemeName;
  events: readonly EventMarker[];
  selection: FrameSelection | null;
  size?: readonly [number, number, number];
  /** The geomap's focus mark (ADR-0027), replayed on a rebind when set; a camera key is not. */
  focusMark: string | null;
  /** The host's emphasised series (#535). */
  emphasis: string | null;
  /** One dot on the crosshair (T27-016). */
  oneDot: boolean;
}

export interface RoutingOptions {
  /** The engine's kinds (tests); default `ENGINE_KINDS`. */
  readonly kinds?: ReadonlySet<VisKind>;
  /** How long an engine-kind frame waits for the boot before drawing on Canvas 2D meanwhile. */
  readonly bootWaitMs?: number;
  /**
   * The boot retries a failure earlier in the session (`failFlag.ts` `bootPolicy`): this is the
   * frames' `data-engine-reason` until it settles (`retrying:<count>:<reason>`), and an engine-kind
   * frame draws on Canvas 2D at once (the boot wait defaults to 0) and rebinds if the retry boots.
   */
  readonly retrying?: string;
}

/**
 * How long a frame of an engine kind shows Loading while the engine boots (#69 Part 1): past it,
 * it draws on Canvas 2D and rebinds to the engine when the boot completes (the boot race's
 * rebind, plan §3.5). `BOOT_TIMEOUT_MS` covers only the worker's first status reply, so a slow
 * boot on a loaded host would otherwise keep the frame on Loading throughout.
 */
export const BOOT_WAIT_MS = 1_000;

/** The `data-engine` value of a backend's frames. */
const engineName = (b: WasmBackend): string => (b.tier === 't1' ? 'wasm-webgpu' : 'wasm-webgl2');

export class RoutingEngine implements ChartEngine {
  private backend: Promise<WasmBackend | null> | null = null;
  private dead = false;
  /** The booted backend, once its boot resolved; null before and after a failed boot. */
  private booted: WasmBackend | null = null;
  /** Why the boot failed (its error's message), once it did; null before and after a boot. */
  private bootFailure: string | null = null;
  readonly kinds: ReadonlySet<VisKind>;
  readonly bootWaitMs: number;
  /** `RoutingOptions.retrying`: the reason while a retried boot runs; null for a first boot. */
  readonly retrying: string | null;

  constructor(
    private readonly load: () => Promise<WasmBackend>,
    private readonly canvas2d: ChartEngine,
    o: RoutingOptions = {},
  ) {
    this.kinds = o.kinds ?? ENGINE_KINDS;
    this.retrying = o.retrying ?? null;
    this.bootWaitMs = o.bootWaitMs ?? (this.retrying === null ? BOOT_WAIT_MS : 0);
  }

  createFrame(canvas: HTMLCanvasElement, init: FrameInit): ChartFrame {
    this.start();
    return new RoutingFrame(this, canvas, init);
  }

  /**
   * Starts the boot if it has not started (#649): a chart route calls this as it opens, before any
   * frame, so the engine loads beside the board and its queries; the first frame reuses that boot.
   * Idempotent: the backend is loaded once per page.
   */
  start(): void {
    // The boot's outcome is logged once, at info, in every build.
    this.backend ??= this.load().then(
      (b) => {
        this.booted = b;
        b.onDead?.(() => {
          this.kill();
        });
        console.info(`pulsus engine: ready on ${engineName(b)}`);
        return b;
      },
      (e: unknown) => {
        // #611: the log and `data-engine-reason` name a category only.
        this.bootFailure = engineReason(e instanceof Error ? e.message : String(e));
        console.info(`pulsus engine: failed: ${this.bootFailure}`);
        return null;
      },
    );
  }

  /** The boot has settled (booted or failed). */
  bootSettled(): boolean {
    return this.booted !== null || this.bootFailure !== null;
  }

  /** Why the boot failed; null while it runs and after it booted. */
  bootFailed(): string | null {
    return this.bootFailure;
  }

  /** The backend now, when it has booted and is not dead (synchronous). */
  bootedNow(): WasmBackend | null {
    return this.dead ? null : this.booted;
  }

  /**
   * Whether an engine kind may go to the GPU now (plan §3.5): no `canvas2d` flag, the session not
   * failed, the engine booted and alive.
   */
  gpuUsable(): boolean {
    return !engineFlagCanvas2d() && !sessionFailed() && this.bootedNow() !== null;
  }

  /** The backend, or null when it did not boot or has failed for good. */
  backendNow(): Promise<WasmBackend | null> {
    if (this.dead || this.backend === null) return Promise.resolve(null);
    return this.backend.then((b) => (this.dead ? null : b));
  }

  /** ADR-0100: a scene of boxes has no other form here, so there is no fallback: the reason goes. */
  async boxes(): Promise<BoxEngine | string> {
    if (engineFlagCanvas2d()) return 'forced';
    this.start();
    const b = await this.backendNow();
    if (b === null) return this.bootFailure ?? 'engine';
    return {
      name: engineName(b),
      createBoxes: (canvas, id, onFail) =>
        b.createFrame(
          canvas.transferControlToOffscreen(),
          { id, timeZone: 'UTC', keyTarget: null },
          (reason) => {
            if (reason === 'trap') this.kill();
            onFail(reason);
          },
        ) as EngineFrame & BoxEngineFrame,
    };
  }

  isDead(): boolean {
    return this.dead;
  }

  /** A fatal engine failure: later frames go to Canvas 2D. */
  kill(): void {
    this.dead = true;
  }

  get fallback(): ChartEngine {
    return this.canvas2d;
  }
}

class RoutingFrame implements ChartFrame {
  private readonly state: State = {
    view: '2d',
    events: [],
    selection: null,
    focusMark: null,
    emphasis: null,
    oneDot: false,
  };
  private readonly listeners = new Map<keyof FrameEvents, Set<Listener>>();
  private inner: ChartFrame | null = null;
  /** Frozen (`freeze`): a frame bound later is frozen too. */
  private frozen = false;
  private innerOffs: (() => void)[] = [];
  private mode: 'unbound' | 'binding' | 'bound' | 'disposed' = 'unbound';
  /** The backend of the bound frame. */
  private on2d = false;
  /** Bumped on every (re)bind: callbacks of an older backend frame are ignored. */
  private gen = 0;
  private live: HTMLCanvasElement;
  /** The last hover forwarded from the bound frame was not null. */
  private hoverShown = false;
  private readonly created: Element[] = [];
  private observer: MutationObserver | null = null;
  /** The engine failed this frame (`failed`): it never goes back to the engine (plan §3.5). */
  private frameFailed = false;
  /** The backend's reason when it failed this frame (`surface`, `readback`, `trap`). */
  private failReason = '';
  /** While binding: the wait after which the frame draws on Canvas 2D until the boot completes. */
  private bootWait: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly engine: RoutingEngine,
    private readonly original: HTMLCanvasElement,
    private readonly init: FrameInit,
  ) {
    this.live = original;
    // The boot completion (plan §3.5): once, with the latest spec at that moment.
    void engine.backendNow().then((b) => {
      this.onBoot(b);
    });
  }

  private engineKind(spec: VisSpec | undefined): boolean {
    return spec !== undefined && this.engine.kinds.has(spec.kind);
  }

  private usable(): boolean {
    return this.engine.gpuUsable() && !this.frameFailed;
  }

  setSpec(spec: VisSpec): void {
    this.route(spec);
    this.refreshReason();
  }

  /** Binds or rebinds the frame for `spec` (the table at the head of this file). */
  private route(spec: VisSpec): void {
    this.state.spec = spec;
    if (this.inner !== null && !this.on2d) {
      if (this.engineKind(spec)) {
        this.inner.setSpec(spec);
        return;
      }
      // The kind swap: Canvas 2D on a fresh canvas, without a notice.
      this.swapOut();
      this.bindCanvas2d(this.freshCanvas());
      return;
    }
    if (this.inner !== null) {
      const b = this.engine.bootedNow();
      if (b !== null && this.engineKind(spec) && this.usable()) {
        this.rebind(b);
        return;
      }
      this.inner.setSpec(spec);
      return;
    }
    if (this.mode === 'binding') {
      // An engine kind replaced by another while the engine boots binds Canvas 2D at once.
      if (!this.engineKind(spec)) this.bindCanvas2d(this.live);
      return;
    }
    if (this.mode !== 'unbound') return;
    if (!this.engineKind(spec) || this.engine.isDead() || engineFlagCanvas2d()) {
      this.bindCanvas2d(this.live);
      return;
    }
    const b = this.engine.bootedNow();
    if (b !== null) {
      this.bindWasm(b, this.live);
      return;
    }
    this.mode = 'binding';
    this.bootWait = setTimeout(() => {
      this.bootWait = null;
      if (this.mode === 'binding') this.bindCanvas2d(this.live);
    }, this.engine.bootWaitMs);
  }

  private stopBootWait(): void {
    if (this.bootWait === null) return;
    clearTimeout(this.bootWait);
    this.bootWait = null;
  }

  /** The boot settled (plan §3.5): bind a waiting frame, or rebind a Canvas 2D one. */
  private onBoot(b: WasmBackend | null): void {
    this.settleBoot(b);
    this.refreshReason();
  }

  private settleBoot(b: WasmBackend | null): void {
    this.stopBootWait();
    if (this.mode === 'disposed') return;
    if (b === null || this.engine.isDead()) {
      if (this.mode === 'binding') this.bindCanvas2d(this.live);
      return;
    }
    const spec = this.state.spec;
    if (this.mode === 'binding') {
      if (this.engineKind(spec) && this.usable()) this.bindWasm(b, this.live);
      else this.bindCanvas2d(this.live);
      return;
    }
    if (this.mode === 'bound' && this.on2d && this.engineKind(spec) && this.usable()) {
      this.rebind(b);
    }
  }

  /**
   * The rebind (plan §3.5): a fresh canvas, the current one retired, the Canvas 2D frame disposed
   * and `hover: null` emitted once, then the state replayed into the engine frame.
   */
  private rebind(b: WasmBackend): void {
    const fresh = this.freshCanvas();
    this.swapOut();
    this.bindWasm(b, fresh);
  }

  /** Unbinds for a swap: the frame's hover goes with it, once. */
  private swapOut(): void {
    this.hoverShown = true;
    this.unbind();
  }

  setView(view: '2d' | '3d', motion: 'morph' | 'cut'): void {
    this.state.view = view;
    this.inner?.setView(view, motion);
  }

  setView3dStyle(style: 'waterfall' | 'perspective'): void {
    this.inner?.setView3dStyle?.(style);
  }

  freeze(): void {
    this.frozen = true;
    this.inner?.freeze?.();
  }

  setData(data: FrameData): void {
    const d = faults === null ? data : faults.data(data);
    this.state.data = d;
    this.inner?.setData(d);
  }

  setTimeWindow(w: TimeWindow, motion?: TimeMotion): void {
    this.state.window = w;
    this.inner?.setTimeWindow(w, motion);
  }

  setTheme(theme: ThemeName): void {
    this.state.theme = theme;
    this.inner?.setTheme(theme);
  }

  setEvents(events: readonly EventMarker[]): void {
    this.state.events = events;
    this.inner?.setEvents(events);
  }

  setSelection(sel: FrameSelection | null): void {
    this.state.selection = sel;
    this.inner?.setSelection(sel);
  }

  setEmphasis(key: string | null): void {
    this.state.emphasis = key;
    this.inner?.setEmphasis?.(key);
  }

  setOneDot(one: boolean): void {
    this.state.oneDot = one;
    this.inner?.setOneDot?.(one);
  }

  setFocusMark(id: string | null): void {
    this.state.focusMark = id;
    this.inner?.setFocusMark(id);
  }

  cameraKey(k: CameraKey): void {
    this.inner?.cameraKey(k);
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.state.size = [cssWidth, cssHeight, dpr];
    this.inner?.resize(cssWidth, cssHeight, dpr);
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

  dispose(): void {
    this.stopBootWait();
    this.original.parentElement?.removeAttribute('data-engine-reason');
    this.mode = 'disposed';
    this.unbind();
    this.observer?.disconnect();
    this.observer = null;
    for (const el of this.created.splice(0)) el.remove();
  }

  private emit<E extends keyof FrameEvents>(e: E, ev: FrameEvents[E]): void {
    for (const cb of [...(this.listeners.get(e) ?? [])]) (cb as (x: FrameEvents[E]) => void)(ev);
  }

  private unbind(): void {
    for (const off of this.innerOffs.splice(0)) off();
    this.inner?.dispose();
    this.inner = null;
    if (this.hoverShown) {
      this.hoverShown = false;
      // The frame's hover goes with it, unless the frame itself is going.
      if (this.mode !== 'disposed') this.emit('hover', null);
    }
  }

  /** Attaches `frame` and replays the state into it, in order (plan §3.5). */
  private attach(frame: ChartFrame): void {
    this.inner = frame;
    this.mode = 'bound';
    for (const e of EVENTS) {
      this.innerOffs.push(
        frame.on(e, (ev) => {
          if (e === 'hover') this.hoverShown = ev !== null;
          this.emit(e, ev);
        }),
      );
    }
    if (this.frozen) {
      frame.freeze?.();
      return;
    }
    const s = this.state;
    if (s.spec !== undefined) frame.setSpec(s.spec);
    if (s.data !== undefined) frame.setData(s.data);
    if (s.window !== undefined) frame.setTimeWindow(s.window);
    if (s.theme !== undefined) frame.setTheme(s.theme);
    frame.setEvents(s.events);
    frame.setSelection(s.selection);
    if (s.emphasis !== null) frame.setEmphasis?.(s.emphasis);
    if (s.oneDot) frame.setOneDot?.(true);
    if (s.size !== undefined) frame.resize(...s.size);
    if (s.focusMark !== null) frame.setFocusMark(s.focusMark);
    // A bind starts in 2D (plan §3.5: the view replayed as 2D, cut); the frame's 3D availability.
    s.view = '2d';
    if (!this.on2d) frame.setView('2d', 'cut');
    this.emit('view3d', { available: !this.on2d, view: '2d', p: 0 });
    this.refreshReason();
  }

  /**
   * The frame host's `data-engine-reason` (the canvas's parent, ChartFrame's host): why this frame
   * is not on the engine, absent when it is (or has no spec yet). `boot-pending`,
   * `retrying:<count>:<reason>`, `boot-failed:<reason>`, `unsupported-kind`, `forced` or `failed:<reason>` (this frame or the
   * engine failed after boot).
   */
  private refreshReason(): void {
    const host = this.original.parentElement;
    if (host === null || this.mode === 'disposed') return;
    const r = this.reasonNow();
    if (r === null) host.removeAttribute('data-engine-reason');
    else host.setAttribute('data-engine-reason', r);
  }

  private reasonNow(): string | null {
    if (this.mode === 'unbound' || (this.mode === 'bound' && !this.on2d)) return null;
    if (!this.engineKind(this.state.spec)) return 'unsupported-kind';
    if (engineFlagCanvas2d()) return 'forced';
    if (this.frameFailed) return `failed:${engineReason(this.failReason)}`;
    const why = this.engine.bootFailed();
    if (why !== null) return `boot-failed:${why}`;
    if (this.engine.isDead()) return 'failed:engine';
    // A retried boot runs with the session still marked: its own reason until it settles.
    if (this.engine.retrying !== null && !this.engine.bootSettled()) return this.engine.retrying;
    if (sessionFailed()) return 'failed:engine';
    return 'boot-pending';
  }

  private bindCanvas2d(canvas: HTMLCanvasElement): void {
    this.stopBootWait();
    this.gen += 1;
    this.on2d = true;
    canvas.dataset['engine'] = 'canvas2d';
    try {
      this.attach(this.engine.fallback.createFrame(canvas, this.init));
    } catch {
      this.mode = 'bound';
      console.warn('pulsus chart: the basic renderer could not make the frame');
    }
  }

  private bindWasm(b: WasmBackend, canvas: HTMLCanvasElement): void {
    const gen = ++this.gen;
    this.on2d = false;
    const offscreen = canvas.transferControlToOffscreen();
    canvas.dataset['engine'] = engineName(b);
    const inner = b.createFrame(offscreen, this.init, (reason) => {
      if (gen === this.gen && this.mode === 'bound') this.onFail(b, reason);
    });
    this.attach(new ControlledFrame(canvas, this.init, inner));
  }

  /** A backend failure (plan #68 C1 §4.3): rebind on a fresh canvas, to the engine or Canvas 2D. */
  private onFail(b: WasmBackend, reason: string): void {
    this.unbind();
    if (reason === 'trap') this.engine.kill();
    if (reason !== 'restart') {
      this.frameFailed = true;
      this.failReason = reason;
    }
    const fresh = this.freshCanvas();
    if (reason === 'restart' && !this.engine.isDead()) this.bindWasm(b, fresh);
    else this.bindCanvas2d(fresh);
    this.notice();
  }

  /**
   * Retires the live canvas and puts a fresh one after it: ChartFrame's own canvas is hidden; one
   * this frame created is removed, so at most one canvas is ever retired (plan §3.5).
   */
  private freshCanvas(): HTMLCanvasElement {
    const old = this.live;
    old.setAttribute('data-retired', '');
    old.hidden = true;
    old.setAttribute('aria-hidden', 'true');
    old.style.setProperty('display', 'none', 'important');
    const fresh = document.createElement('canvas');
    fresh.className = this.original.className;
    const role = this.original.getAttribute('role');
    if (role !== null) fresh.setAttribute('role', role);
    const label = this.original.getAttribute('aria-label');
    if (label !== null) fresh.setAttribute('aria-label', label);
    old.after(fresh);
    if (old !== this.original) {
      old.remove();
      const k = this.created.indexOf(old);
      if (k >= 0) this.created.splice(k, 1);
    }
    this.created.push(fresh);
    this.live = fresh;
    if (this.observer === null && typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => {
        const l = this.original.getAttribute('aria-label');
        if (l === null) this.live.removeAttribute('aria-label');
        else this.live.setAttribute('aria-label', l);
        this.live.className = this.original.className;
      });
      this.observer.observe(this.original, {
        attributes: true,
        attributeFilter: ['aria-label', 'class'],
      });
    }
    return fresh;
  }

  private notice(): void {
    if (this.created.some((el) => el.hasAttribute('data-engine-notice'))) return;
    const p = document.createElement('p');
    p.setAttribute('role', 'status');
    p.setAttribute('data-engine-notice', '');
    p.className = styles['notice'] ?? '';
    p.textContent = t('chart.engineRecovered');
    this.live.after(p);
    this.created.push(p);
  }
}
