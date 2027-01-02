/**
 * The interim Canvas 2D chart engine (ADR-0014 §3, §4; T01-003 interim exception, until #68). One
 * `Canvas2DFrame` per `<canvas>`, on the main thread. Inputs only store values and schedule one
 * frame; the frame redraws a cached layer when an input changed, then blits it and draws the
 * overlay (crosshair, hover dots, box band), and reports the completed draw (`drawn`, ADR-0019).
 * A canvas whose 2D context the browser lost and restored (`contextrestored`) is blank: the frame
 * draws the layer and the visible canvas again from its stored inputs (#296). It does the same
 * when its canvas comes back into the viewport (`viewport.ts`): a browser may drop an off-screen
 * bitmap with no context event, and nothing else redraws a frame whose inputs did not change.
 *
 * The interim 2D camera (#93, T02 §4.6, ADR-0020) is the shared `FrameController`
 * (`controller/controller.ts`, plan #68 C2a2): a view (time window and value range) previewed every
 * frame from the resident data while a wheel, pinch, swipe or drag is worked, and committed once at
 * the gesture's end (`commit`: wheel idle 300 ms, pointer up). The value-label band is held from the
 * first camera move until a layout transition, so the plot does not move under the pointer (T02-011
 * as amended, T02-021). Windows and ranges it proposes go out as `brush` and `commit` events; the
 * application changes the Context and the pin. This frame is its `Stage`: the last drawn layer.
 *
 * The range morph (`controller/morph.ts`): a `morph` window change tweens the controller's view
 * (and the auto value domain) from the one on screen; each frame ticks it and redraws the layer
 * from the resident data. It arms a reveal: the next line data within `REVEAL_ARM_MS` is drawn left
 * of a sweep with a glowing head, over the series drawn before, which then fade out (the crossfade
 * of ADR-0039). A crossfade alone is the same without the sweep. Under reduced motion the caller
 * cuts (`ChartFrame`), so none of it runs. A `follow` (a refresh; line, bars, heatmap, stat) holds
 * the view until the controller glides it; its data cuts in under the camera with the hover kept.
 * A follow to the same window (a fixed range's refresh) crossfades a line's changed points as its
 * value axis eases. A stat's follow counts its number and eases its sparkline's range with the
 * glide (`statMotion.ts`), held while the pointer is over the tile.
 *
 * Event markers (ADR-0023, `setEvents`) are drawn with the layer, through the drawn view, so they
 * follow the preview; their labels' boxes go out in the `a11y` summary (`eventLabels`).
 *
 * A bar chart (ADR-0028, ADR-0029) has no camera: its pointer events and its key target's keys go
 * to `BarInput` (`mark`, `pick`, the focus mark and the brush band in the overlay), and its wheel,
 * gestures, double click and context menu are ignored.
 *
 * A histogram (ADR-0045) has no camera either: its pointer and key events go to `HistInput`
 * (`hover` with `tMs` null, `select` with a `bin` or `xRange` item, the focus outline and the brush
 * in the overlay), which also reads the page selection's counts for the layer (T21-015).
 *
 * A geomap (ADR-0027, plan #234 Part 2 §4.1) is drawn by its scene (`geo/scene.ts`), imported on the
 * frame's first `geomap` spec (`loadGeoModule`). The frame stores and forwards its inputs; the
 * scene owns the camera and input and paints the visible canvas directly (no layer cache). Until the
 * module resolves the frame paints `map-water` and reports no `drawn`. Each load takes a generation
 * (`geoGen`); leaving the kind and `dispose` bump it, so a late module attaches nothing.
 */
import type {
  CameraKey,
  ChartEngine,
  ChartFrame,
  EventMarker,
  FrameData,
  FrameEvents,
  FrameInit,
  FrameSelection,
  FrameSummary,
  GlideView,
  HoverEvent,
  SeriesFrame,
  ThemeName,
  TimeMotion,
  TimeWindow,
  VisSpec,
} from '../api';
import { FrameController } from '../controller/controller';
import type { BarHooks, Point, Stage, StageModel } from '../controller/stage';
import { BarInput } from './barInput';
import { BarMotion } from './barMotion';
import { BAR_FONT } from './layout';
import { drawBarOverlay, type BarPick, type BarScroll } from './barchart';
import { GaugeScroll } from './gaugeScroll';
import type { Ctx2D } from './ctx';
import {
  AXIS_FONT,
  drawLayer,
  dotOf,
  drawOverlay,
  lineAutoDomain,
  forgetValueBands,
  minValueBand,
  MAX_SERIES,
  releaseScratch,
  STAT_FONT,
  type DimScratch,
  type LayerModel,
  type LineReveal,
} from './draw';
import { REVEAL_ARM_MS, REVEAL_MS, revealAt, sameKeys, sameSeries } from '../controller/morph';
import { statValue } from '../../data/frames';
import { sparkRange } from './sparkline';
import { StatTween, type StatShown } from './statMotion';
import { formatOf } from '../../vis/fieldFormat';
import { mappingOf } from '../../vis/mappings';
import { windowWheelLatch, type WheelLatch } from './input';
import { hoverAt } from './pick';
import { themeColours } from './palette';
import { sameSelection, type Listener } from './gesture';
import { pickItem } from './select';
import type { GeoScene } from './geo/scene';
import { pageViewport, type ViewportWatch } from './viewport';
import { patternTiles, type PatternTiles } from './patternTiles';
import { drawHistOverlay, type HistPick } from './histogram';
import { HistInput } from './histInput';
import { StateKeys } from './stateInput';
import { reducedMotion } from '../../theme/motion';
import { chartPatterns, subscribePatterns } from '../../theme/chartPatterns';
import { axisUnitOf } from '../../vis/style';
import { sameButColours } from '../specSeries';

export { MAX_SERIES };

/** The browser gives no 2D context; the component shows `chart.unsupported`. */
export class ChartUnsupportedError extends Error {
  override readonly name = 'ChartUnsupportedError';
}

export interface Canvas2DOptions {
  /** Default `requestAnimationFrame`. */
  requestFrame?: (cb: () => void) => number;
  /** Default `cancelAnimationFrame`. */
  cancelFrame?: (id: number) => void;
  /** Default `c.getContext('2d')`. */
  contextOf?: (c: HTMLCanvasElement) => Ctx2D | null;
  /** The layer cache canvas; default `document.createElement('canvas')`. */
  createCanvas?: () => HTMLCanvasElement;
  /** Default `document.fonts`. */
  fonts?: Pick<FontFaceSet, 'load'> | null;
  /** Default `performance.now`. */
  now?: () => number;
  /** Default `setTimeout`. */
  setTimer?: (cb: () => void, ms: number) => number;
  /** Default `clearTimeout`. */
  clearTimer?: (id: number) => void;
  /** Default: one `windowWheelLatch(globalThis)` per page, created at the first `createFrame`. */
  wheelLatch?: WheelLatch;
  /** The geomap scene module (plan #234 Part 2 §3.1); default `loadGeoModule`. */
  loadGeo?: () => Promise<GeoModule>;
  /**
   * Whether a media query matches (reduced motion, forced colours); default `matchMedia`, and
   * false without it, so the bars land at once and fill as usual there.
   */
  media?: (query: string) => boolean;
  /**
   * Whether category patterns are drawn (T21-003 as amended 2026-11-30); default the "Patterns on
   * charts" preference over `media` (forced colours or more contrast turn them on).
   */
  patterns?: () => boolean;
  /** Whether a frame's canvas is in the viewport (#296); default `pageViewport()`. */
  viewport?: ViewportWatch;
}

/** The page's media queries; false without `matchMedia`. */
function pageMedia(query: string): boolean {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches;
}

/**
 * Motion runs only where the page can say it is wanted (`matchMedia`) and it is not reduced: the
 * Motion preference over the system setting (`theme/motion`, VL-016 as amended).
 */
function motionReduced(media: (q: string) => boolean, own: boolean): boolean {
  if (!own && typeof globalThis.matchMedia !== 'function') return true;
  return reducedMotion(media);
}

/** The geomap scene's dynamic entry (ADR-0027): imported on a frame's first `geomap` spec. */
export type GeoModule = typeof import('./geo/scene');

/**
 * A loader of the geo module over `imp`: one shared promise, kept on success; a rejection clears
 * it, so the next call imports again (plan #234 Part 2 §3.1).
 */
export function geoModuleLoader(imp: () => Promise<GeoModule>): () => Promise<GeoModule> {
  let pending: Promise<GeoModule> | null = null;
  return () => {
    if (pending === null) {
      const p = imp();
      pending = p;
      p.catch(() => {
        if (pending === p) pending = null;
      });
    }
    return pending;
  };
}

/** The page's geo module loader. */
export const loadGeoModule: () => Promise<GeoModule> = geoModuleLoader(() => import('./geo/scene'));

interface Resolved {
  requestFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
  contextOf: (c: HTMLCanvasElement) => Ctx2D | null;
  createCanvas: () => HTMLCanvasElement;
  fonts: Pick<FontFaceSet, 'load'> | null;
  now: () => number;
  setTimer: (cb: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
  wheelLatch: WheelLatch;
  loadGeo: () => Promise<GeoModule>;
  media: (query: string) => boolean;
  /** `media` was given (tests): motion follows it alone. */
  ownMedia: boolean;
  patterns: () => boolean;
  viewport: ViewportWatch;
}

/** The page's wheel latch: one passive window listener, created with the first frame. */
let pageLatch: WheelLatch | null = null;
/** The page's wheel latch (shared with `ControlledFrame`'s default). */
export function defaultLatch(): WheelLatch {
  if (pageLatch === null) {
    const target = globalThis as unknown as Partial<Pick<Window, 'addEventListener'>>;
    pageLatch =
      typeof target.addEventListener === 'function'
        ? windowWheelLatch(target as Pick<Window, 'addEventListener'>)
        : { lastPageWheel: () => -Infinity };
  }
  return pageLatch;
}

export class Canvas2DEngine implements ChartEngine {
  private readonly o: Canvas2DOptions;

  constructor(o: Canvas2DOptions = {}) {
    this.o = o;
  }

  /** Throws `ChartUnsupportedError` when either canvas has no 2D context. */
  createFrame(canvas: HTMLCanvasElement, init: FrameInit): ChartFrame {
    const o = this.o;
    const r: Resolved = {
      requestFrame: o.requestFrame ?? ((cb) => requestAnimationFrame(cb)),
      cancelFrame:
        o.cancelFrame ??
        ((id) => {
          cancelAnimationFrame(id);
        }),
      contextOf: o.contextOf ?? ((c) => c.getContext('2d')),
      createCanvas: o.createCanvas ?? (() => document.createElement('canvas')),
      fonts:
        o.fonts === undefined
          ? ((globalThis.document as Document | undefined)?.fonts ?? null)
          : o.fonts,
      now: o.now ?? (() => performance.now()),
      setTimer: o.setTimer ?? ((cb, ms) => Number(setTimeout(cb, ms))),
      clearTimer:
        o.clearTimer ??
        ((id) => {
          clearTimeout(id);
        }),
      wheelLatch: o.wheelLatch ?? defaultLatch(),
      loadGeo: o.loadGeo ?? loadGeoModule,
      media: o.media ?? pageMedia,
      ownMedia: o.media !== undefined,
      patterns: o.patterns ?? (() => chartPatterns(o.media)),
      viewport: o.viewport ?? pageViewport(),
    };
    return new Canvas2DFrame(canvas, init, r);
  }
}

/** The kinds whose input is `BarInput` (ADR-0028, ADR-0047). */
const isCategorical = (spec: VisSpec | null): boolean =>
  spec?.kind === 'barchart' || spec?.kind === 'bargauge';

class Canvas2DFrame implements ChartFrame {
  private readonly ctx: Ctx2D;
  private readonly layer: HTMLCanvasElement;
  private readonly layerCtx: Ctx2D;
  /** The dim layer's scratch canvas (plan #68 C2c2 §1, ADR-0032): 0×0 unless a selection dims. */
  private readonly dim: DimScratch;
  private spec: VisSpec | null = null;
  private data: FrameData | null = null;
  /** The last `setEvents` (ADR-0023); [] = none. */
  private events: readonly EventMarker[] = [];
  /** The last `setSelection` (ADR-0025); null = none. */
  private selection: FrameSelection | null = null;
  /** The last `setEmphasis` (#535): the host's emphasised series; null = none. */
  private hostEmphasis: string | null = null;
  private oneDot = false;
  /** The emphasised series the layer cache was drawn with (#535); null = none. */
  private drawnEmphasis: string | null = null;
  private theme: ThemeName = 'dark';
  private cssW = 0;
  private cssH = 0;
  private dpr = 1;
  private layerDirty = false;
  /**
   * The layer cache misses the frame on screen: a refresh follow's motion frame (or a layer frame
   * after it) drew its layer straight onto the visible canvas (ADR-0054); the next frame that draws
   * only the overlay draws the cache again first.
   */
  private layerStale = false;
  /** The last layer drawn was a follow's motion frame (ADR-0054). */
  private moved = false;
  /** The landed summary's timer (ADR-0054); null: none pending. */
  private landing: number | null = null;
  private hoverDirty = false;
  private scheduled: number | null = null;
  private disposed = false;
  private model: LayerModel | null = null;
  /** What the controller reads of `model` (plan #68 C2a2 §3.1). */
  private stageModel: StageModel | null = null;
  private summaryKey = '';
  private lastHover: HoverEvent | null = null;
  /**
   * A reveal or crossfade in progress (the range morph, ADR-0039): the series drawn before, under
   * the new ones, and when it started; `sweepMs` 0 is the crossfade alone.
   */
  private fade: {
    readonly prev: readonly SeriesFrame[];
    readonly startMs: number;
    readonly sweepMs: number;
  } | null = null;
  /** When a `morph` window change armed the reveal of the next data; null: not armed. */
  private armedAt: number | null = null;
  /** A stat's refresh motion (its number and sparkline range); null: none. */
  private statTween: StatTween | null = null;
  private readonly listeners = new Map<keyof FrameEvents, Set<Listener>>();
  /** The bar chart's `mark` and `pick` (ADR-0028). */
  private readonly bar = new BarInput(this.emit.bind(this), () => {
    this.schedule();
  });
  /** The histogram's `hover`, `select` and selection read (ADR-0045). */
  private readonly hist = new HistInput(
    this.emit.bind(this),
    () => {
      this.schedule();
    },
    () => {
      this.invalidate();
    },
    () => this.r.now(),
  );
  /** The state timeline's keyboard focus (T21-005) and pattern tiles (T21-003). */
  private readonly stateKeys = new StateKeys();
  private readonly tiles: PatternTiles;
  private readonly unpatterns: () => void;
  /** The bar chart's grow-in and hover emphasis. */
  private readonly barMotion = new BarMotion(() => motionReduced(this.r.media, this.r.ownMedia));
  /** The drawn categories' keys and values: a change grows the bars in again. */
  private barData = '';
  /** The last frame drew the bar chart in motion. */
  private barWasAnimating = false;
  /** A bar gauge's row scroll (ADR-0047). */
  private readonly gauge = new GaugeScroll(() => {
    this.invalidate();
  });
  /** The bar gauge's scroll as its pick model reads it. */
  private readonly gaugeApi: BarScroll = {
    offset: () => this.gauge.offset,
    reveal: (i) => {
      this.gauge.reveal(i, this.barPick()?.gauge ?? null);
    },
  };
  /** The camera (#93): the shared controller, this frame its stage. */
  private readonly ctl: FrameController;
  /** A geomap's scene (ADR-0027), once its module resolved for the current generation. */
  private geo: GeoScene | null = null;
  /** Bumped by each geo load, by leaving `geomap` and by `dispose` (the lifecycle guard). */
  private geoGen = 0;
  /** The generation of the load in flight; null: none. */
  private geoPending: number | null = null;
  private geoFocus: string | null = null;
  /** The scene's last hover was a mark: leaving the kind clears it. */
  private geoHover = false;
  /** The canvas left the viewport since its last report in view (#296). */
  private away = false;
  /** Stops the viewport watch (#296). */
  private readonly unwatch: () => void;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly init: FrameInit,
    private readonly r: Resolved,
  ) {
    const ctx = r.contextOf(canvas);
    if (ctx === null) throw new ChartUnsupportedError('no 2D context');
    this.ctx = ctx;
    this.layer = r.createCanvas();
    const layerCtx = r.contextOf(this.layer);
    if (layerCtx === null) throw new ChartUnsupportedError('no 2D context for the layer');
    this.layerCtx = layerCtx;
    const scratch = r.createCanvas();
    const scratchCtx = r.contextOf(scratch);
    if (scratchCtx === null) throw new ChartUnsupportedError('no 2D context for the dim layer');
    this.dim = { canvas: scratch, ctx: scratchCtx };
    releaseScratch(this.dim);
    this.tiles = patternTiles(r.createCanvas, r.contextOf, r.patterns);
    // The "Patterns on charts" preference or the system changed: draw again with or without them.
    this.unpatterns = subscribePatterns(() => {
      if (this.spec?.kind === 'geomap') this.schedule();
      else this.changed();
    });
    // A histogram's input goes to `HistInput` through the same hooks (ADR-0045).
    const h = this.hist;
    const hooks: BarHooks = {
      down: (e, p) => (this.isHist() ? h.down(e, p) : this.bar.down(e, p, this.barPick())),
      move: (e, p) => {
        if (this.isHist()) {
          h.move(this.histPick(), e.pointerId, p);
          return;
        }
        this.bar.move(this.barPick(), e.pointerId, p);
        this.syncBarHover();
      },
      up: (e, p) => {
        if (this.isHist()) h.up(this.histPick(), e.pointerId, p);
        else this.bar.up(this.barPick(), e.pointerId, p);
      },
      cancel: () => {
        if (this.isHist()) h.cancel();
        else this.bar.cancel();
      },
      clearMark: () => {
        if (this.isHist()) {
          h.clearHover();
          return;
        }
        this.bar.clearMark();
        this.syncBarHover();
      },
      leave: () => {
        if (this.isHist()) {
          h.hoverEnd(this.histPick());
          return;
        }
        this.bar.hoverEnd(this.barPick());
        this.syncBarHover();
      },
      key: (e) => {
        if (this.isHist()) {
          h.key(e, this.histPick());
          return;
        }
        this.bar.key(e, this.barPick());
        this.syncBarHover();
      },
      wheel: (e) => {
        if (!this.gauge.wheel(e, this.barPick()?.gauge ?? null)) return false;
        // The rows moved under the pointer: its mark ends until it moves again.
        this.bar.clearMark();
        this.syncBarHover();
        return true;
      },
      focus: () => {
        if (this.isHist()) {
          h.focusIn(this.histPick());
          return;
        }
        this.bar.focusIn(this.barPick());
        this.syncBarHover();
      },
      blur: () => {
        if (this.isHist()) {
          h.blur();
          return;
        }
        this.bar.blur();
        this.syncBarHover();
      },
      dispose: () => {
        h.dispose();
        this.bar.dispose();
      },
    };
    const stage: Stage = {
      model: () => this.stageModel,
      redraw: () => {
        this.invalidate();
      },
      hover: () => {
        this.hoverDirty = true;
        this.schedule();
      },
      clearHover: () => {
        this.clearHover();
      },
      select: (p) => {
        this.select(p);
      },
      boxChanged: () => {
        this.schedule();
      },
      key: (e) => this.stateKey(e),
      focused: () => this.spec?.kind === 'stateTimeline' && this.stateKeys.active,
      blur: () => {
        if (this.stateKeys.clear()) {
          this.hoverDirty = true;
          this.schedule();
        }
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
      followed: () => {
        // A stat's motion held under the pointer runs with the glide.
        if (this.statTween === null) return;
        this.statTween.start();
        this.invalidate();
      },
    };
    this.ctl = new FrameController(
      canvas,
      init,
      stage,
      {
        now: r.now,
        setTimer: r.setTimer,
        clearTimer: r.clearTimer,
        wheelLatch: r.wheelLatch,
        emit: this.emit.bind(this),
      },
      hooks,
    );
    // A lost 2D context comes back blank (`contextrestored`, HTML canvas): repaint the layer and
    // the visible canvas from the stored inputs (#296). Nothing else redraws a frame whose inputs
    // did not change, such as a stat that only scrolled out of view and back.
    for (const c of [canvas, this.layer]) c.addEventListener('contextrestored', this.onRestored);
    // A browser may also drop an off-screen bitmap with no context event (#296): coming back into
    // view repaints both canvases from the stored inputs.
    this.unwatch = r.viewport(canvas, (inView) => {
      if (!inView) {
        this.away = true;
        return;
      }
      if (!this.away) return;
      this.away = false;
      this.invalidate();
    });
    for (const f of [AXIS_FONT, BAR_FONT, STAT_FONT]) {
      const loaded = (): void => {
        forgetValueBands(this.layerCtx);
        forgetValueBands(this.ctx);
        this.invalidate();
      };
      r.fonts?.load(f).then(loaded, loaded);
    }
  }

  setSpec(spec: VisSpec): void {
    if (this.disposed) return;
    const prev = this.spec;
    if (prev !== null && spec.kind !== prev.kind) {
      // A kept canvas never shows the previous kind; the redraw follows in the next frame (#90).
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    if (prev?.kind === 'geomap' && spec.kind !== 'geomap') this.leaveGeo();
    this.spec = spec;
    this.ctl.setSpec(spec);
    if (spec.kind === 'geomap') {
      if (this.geo !== null) this.geo.setSpec(spec);
      else this.loadGeo();
      this.schedule();
      return;
    }
    if (prev !== null && sameButColours(prev, spec)) {
      // Other colours move no mark: the hover stays, read again in them.
      this.hoverDirty = true;
      this.invalidate();
      return;
    }
    this.changed();
  }

  setData(data: FrameData): void {
    if (this.disposed) return;
    const prev = this.data;
    const now = this.r.now();
    const armed = this.armedAt !== null && now - this.armedAt < REVEAL_ARM_MS;
    const line =
      data.kind === 'series' &&
      prev?.kind === 'series' &&
      this.spec?.kind === 'line' &&
      this.model !== null &&
      data.series !== prev.series;
    this.data = data;
    // A stat's data, a grid's included: a refresh's lets its follow glide (the sparklines move with
    // the window), with the board's other charts.
    const stat =
      this.spec?.kind === 'stat' &&
      (data.kind === 'series' || data.kind === 'scalar' || data.kind === 'stats');
    // A stat of one tile counts its number on a refresh (a grid's tiles cut in).
    const counts = stat && !(data.kind === 'stats' && data.tiles.length !== 1);
    // A refresh's data (the follow): no reveal and no layout change; the value axis eases.
    const follow = (data.kind === 'series' || stat) && this.ctl.followData();
    this.statTween = counts && follow ? this.statMotion(data) : null;
    // A fixed range's refresh: the changed points crossfade under the easing axis.
    const changed =
      line &&
      follow &&
      ((this.ctl.followInPlace && !sameSeries(prev.series, data.series)) ||
        // A ranked set that changed (#543, T27-015): the set drawn before fades out.
        !sameKeys(prev.series, data.series));
    this.fade = null;
    if (
      line &&
      (follow
        ? changed || data.transition === 'crossfade'
        : armed || data.transition === 'crossfade')
    ) {
      // The first data for a morphed range sweeps in; a later crossfade only fades.
      const sweep = armed && !follow;
      this.fade = { prev: prev.series, startMs: now, sweepMs: sweep ? REVEAL_MS : 0 };
      if (sweep) this.armedAt = null;
    }
    if (line && !follow && (armed || this.ctl.animating)) this.ctl.startValueMorph();
    if (this.spec?.kind === 'geomap') {
      if (data.kind === 'geo') this.geo?.setData(data.geo);
      return;
    }
    this.bar.newData();
    if (this.isHist()) {
      this.hist.newData();
      this.readSelection();
    }
    if (isCategorical(this.spec) && data.kind === 'categories') {
      const sig = JSON.stringify(data.categories.map((r) => [r.key, r.value]));
      if (sig !== this.barData) {
        this.barData = sig;
        this.barMotion.restart(this.r.now());
      }
    }
    if (follow) {
      // The hover stays at the pointer: its rows are read again from the new data.
      this.hoverDirty = true;
      this.invalidate();
      return;
    }
    this.changed();
  }

  setTimeWindow(w: TimeWindow, motion: TimeMotion = 'cut'): void {
    if (this.disposed) return;
    // A state timeline's camera tweens too (no reveal: its marks are recomputed each frame).
    const kind = this.spec?.kind;
    const morph = motion === 'morph' && (kind === 'line' || kind === 'stateTimeline');
    const follow = motion === 'follow';
    this.armedAt = morph && kind === 'line' ? this.r.now() : null;
    if (!morph && !follow) this.fade = null;
    if (!follow) this.statTween = null;
    // A geomap stores the window and draws nothing for it (ADR-0027 (2)). A follow the controller
    // holds returns false: nothing changes on screen yet.
    const m = morph ? 'morph' : follow ? 'follow' : 'cut';
    if (this.ctl.setTimeWindow(w, m) && this.spec?.kind !== 'geomap') this.changed();
  }

  /**
   * The event markers (ADR-0023), drawn in the layer through the view's time transform, so they
   * follow a gesture's preview. Gaining or losing every event moves the plot (the label band): the
   * hover is cleared then, as for any layout input; other changes only redraw the layer.
   */
  setEvents(events: readonly EventMarker[]): void {
    if (this.disposed || events === this.events) return;
    const band = this.events.length > 0 !== events.length > 0;
    this.events = events;
    if (this.spec?.kind === 'geomap') return;
    if (band) this.changed();
    else this.invalidate();
  }

  /** ADR-0025: drawn in the layer pass of the next frame; an equal selection redraws nothing. */
  setSelection(sel: FrameSelection | null): void {
    if (this.disposed || sameSelection(sel, this.selection)) return;
    this.selection =
      sel === null ? null : { keys: [...sel.keys], fromMs: sel.fromMs, toMs: sel.toMs };
    if (this.spec?.kind === 'geomap') {
      this.geo?.setSelection(this.selection);
      return;
    }
    // A histogram redraws once its counts are read (T21-016).
    if (this.isHist()) {
      this.readSelection();
      return;
    }
    this.invalidate();
  }

  /**
   * The host's emphasised series (#535): a line draws it in the next frame as its own pointer
   * hover's line (which wins over it); an equal key redraws nothing.
   */
  setEmphasis(key: string | null): void {
    if (this.disposed || key === this.hostEmphasis) return;
    this.hostEmphasis = key;
    this.schedule();
  }

  /** One dot on a line's crosshair, the tooltip's series' (T27-016), or every row's. */
  setOneDot(one: boolean): void {
    if (this.disposed || one === this.oneDot) return;
    this.oneDot = one;
    this.schedule();
  }

  setTheme(t: ThemeName): void {
    if (this.disposed) return;
    this.theme = t;
    if (this.spec?.kind === 'geomap') {
      this.geo?.setTheme(t);
      this.schedule();
      return;
    }
    this.changed();
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    if (this.disposed) return;
    this.ctl.resize(cssWidth, cssHeight);
    this.cssW = cssWidth;
    this.cssH = cssHeight;
    this.dpr = dpr;
    const w = Math.max(0, Math.round(cssWidth * dpr));
    const h = Math.max(0, Math.round(cssHeight * dpr));
    for (const c of [this.canvas, this.layer]) {
      c.width = w;
      c.height = h;
    }
    if (w === 0 || h === 0) releaseScratch(this.dim);
    if (this.spec?.kind === 'geomap') {
      this.geo?.resize(cssWidth, cssHeight, dpr);
      this.schedule();
      return;
    }
    this.changed();
  }

  /** ADR-0027: a geomap's focus ring and zoom anchor; kept until the scene exists; a no-op elsewhere. */
  setFocusMark(id: string | null): void {
    if (this.disposed) return;
    if (this.spec?.kind === 'bargauge') {
      // ADR-0047: the bar gauge's keyboard focus row, scrolled into view.
      const pick = this.barPick();
      if (id === null) return;
      if (pick === null) this.gauge.pending = id;
      else this.bar.focusKey(pick, id);
      return;
    }
    this.geoFocus = id;
    if (this.spec?.kind === 'geomap') this.geo?.setFocusMark(id);
  }

  /**
   * ADR-0027: one geomap camera key; a no-op on other kinds, and while the scene is still loading
   * (or has no size yet): a key is an action on the map shown, not a queued command.
   */
  cameraKey(k: CameraKey): void {
    if (this.disposed || this.spec?.kind !== 'geomap') return;
    this.geo?.cameraKey(k);
  }

  /** ADR-0044: Canvas 2D draws no 3D (T27-012): a no-op; `view3d.available` is false. */
  setView(): void {
    // The routing frame reports the frame unavailable for 3D.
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
    if (this.landing !== null) this.r.clearTimer(this.landing);
    this.landing = null;
    this.fade = null;
    this.statTween = null;
    this.disposed = true;
    this.geoGen += 1;
    this.geoPending = null;
    this.geo?.dispose();
    this.geo = null;
    if (this.scheduled !== null) this.r.cancelFrame(this.scheduled);
    this.scheduled = null;
    // No commit after dispose: the controller drops the gesture and its timers.
    this.ctl.dispose();
    this.unpatterns();
    this.listeners.clear();
    releaseScratch(this.dim);
    this.unwatch();
    for (const c of [this.canvas, this.layer]) {
      c.removeEventListener('contextrestored', this.onRestored);
      c.width = 0;
      c.height = 0;
    }
    this.model = null;
    this.stageModel = null;
  }

  // Histogram (ADR-0045).

  private isHist(): boolean {
    return this.spec?.kind === 'histogram';
  }

  /** The histogram's pick model, or null when this frame is not a drawn histogram. */
  private histPick(): HistPick | null {
    const pick = this.model?.pick;
    return this.isHist() && pick?.kind === 'histogram' ? pick : null;
  }

  /** The page selection's counts in the histogram's frame (T21-015). */
  private readSelection(): void {
    const d = this.data;
    this.hist.select(d?.kind === 'histogram' ? d.histogram : null, this.selection?.keys ?? []);
  }

  // Geomap (ADR-0027, plan #234 Part 2 §4.1).

  /** Imports the scene for this generation; nothing attaches if the generation moved on. */
  private loadGeo(): void {
    if (this.geoPending !== null) return;
    this.geoGen += 1;
    const gen = this.geoGen;
    this.geoPending = gen;
    this.r.loadGeo().then(
      (mod) => {
        if (gen !== this.geoGen || this.disposed || this.spec?.kind !== 'geomap') return;
        this.geoPending = null;
        this.attachGeo(mod);
      },
      () => {
        if (gen !== this.geoGen) return;
        // The frame stays blank with no `drawn`; the next geomap spec imports again.
        this.geoPending = null;
        // #611: no error text (an import's message names its URL).
        console.warn('pulsus map renderer unavailable');
        // The producer contract (plan #234 Part 3 §4.4a): one summary with no geo part tells the
        // host the renderer could not load, only for the live geomap of this generation.
        if (this.disposed || this.spec?.kind !== 'geomap') return;
        const failed: FrameSummary = {
          kind: 'geomap',
          geo: null,
          seriesTotal: 0,
          seriesShown: 0,
          fromMs: 0,
          toMs: 0,
          min: null,
          max: null,
          last: null,
          plot: { x: 0, y: 0, width: this.cssW, height: this.cssH },
          valueAxis: null,
          thresholdLabels: [],
          eventLabels: [],
        };
        this.summaryKey = JSON.stringify(failed);
        this.emit('a11y', failed);
      },
    );
  }

  /** Creates the scene and replays the spec, data, theme, size, selection and focus mark. */
  private attachGeo(mod: GeoModule): void {
    const spec = this.spec;
    if (spec?.kind !== 'geomap') return;
    const r = this.r;
    const scene = mod.createGeoScene({
      canvas: this.canvas,
      keyTarget: this.init.keyTarget,
      now: r.now,
      setTimer: r.setTimer,
      clearTimer: r.clearTimer,
      wheelLatch: r.wheelLatch,
      emit: (e, ev) => {
        if (e === 'hover') this.geoHover = ev !== null;
        this.emit(e, ev);
      },
      requestDraw: () => {
        this.schedule();
      },
      createCanvas: r.createCanvas,
      contextOf: r.contextOf,
      patterns: r.patterns,
      plain: () => r.media('(forced-colors: active)'),
    });
    this.geo = scene;
    scene.setSpec(spec);
    if (this.data?.kind === 'geo') scene.setData(this.data.geo);
    scene.setTheme(this.theme);
    if (this.cssW > 0 && this.cssH > 0) scene.resize(this.cssW, this.cssH, this.dpr);
    scene.setSelection(this.selection);
    scene.setFocusMark(this.geoFocus);
    this.schedule();
  }

  /** Leaving `geomap`: the scene and its listeners go before the time camera listens again. */
  private leaveGeo(): void {
    this.geoGen += 1;
    this.geoPending = null;
    this.geo?.dispose();
    this.geo = null;
    if (this.geoHover) {
      this.geoHover = false;
      this.emit('hover', null);
    }
  }

  /** A geomap frame: the scene paints the visible canvas; `map-water` until it exists. */
  private geoFrame(): void {
    const ctx = this.ctx;
    const scene = this.geo;
    if (scene === null) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = themeColours(this.theme).map.water;
      ctx.fillRect(0, 0, this.cssW, this.cssH);
      return;
    }
    const start = this.r.now();
    const summary = scene.draw(ctx);
    const end = this.r.now();
    try {
      performance.measure('chart-draw', {
        start,
        end,
        detail: { kind: 'geomap', series: summary.geo?.marks ?? 0, frame: this.init.id ?? null },
      });
      performance.clearMeasures('chart-draw');
    } catch {
      // The User Timing API is optional: drawing does not depend on it.
    }
    const key = JSON.stringify(summary);
    if (key !== this.summaryKey) {
      this.summaryKey = key;
      this.emit('a11y', summary);
    }
    this.presented();
    if (scene.animating()) this.schedule();
  }

  /** The visible canvas is complete at this size (ADR-0019); `glide`: a follow's motion frame. */
  private presented(glide: GlideView | null = null): void {
    // The frame benches time presented frames by this mark (plan #68 C2d1 §1).
    try {
      performance.mark('chart-present', { detail: { frame: this.init.id ?? null } });
      performance.clearMarks('chart-present');
    } catch {
      // The User Timing API is optional: drawing does not depend on it.
    }
    this.emit('drawn', {
      cssWidth: this.cssW,
      cssHeight: this.cssH,
      dpr: this.dpr,
      ...(glide === null ? {} : { glide }),
    });
  }

  // Stage (plan #68 C2a2 §3.1).

  private clearHover(): void {
    if (this.lastHover !== null) {
      this.lastHover = null;
      this.emit('hover', null);
    }
  }

  /** A click (T25-005): the mark under it, once a layer is drawn with a view. */
  private select(p: Point): void {
    const v = this.ctl.view;
    if (this.model !== null && v !== null) {
      this.emit('select', { source: 'pointer', item: pickItem(this.model, v, p) });
    }
  }

  // Inputs.

  private emit<E extends keyof FrameEvents>(e: E, ev: FrameEvents[E]): void {
    for (const cb of [...(this.listeners.get(e) ?? [])]) (cb as (x: FrameEvents[E]) => void)(ev);
  }

  /** A canvas's 2D context was restored with a blank bitmap: draw everything again. */
  private readonly onRestored = (): void => {
    this.invalidate();
  };

  /** A stored input changed: redraw the layer and clear the hover. */
  private changed(): void {
    this.ctl.layoutChanged();
  }

  private invalidate(): void {
    if (this.disposed) return;
    this.layerDirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduled !== null || this.disposed) return;
    this.scheduled = this.r.requestFrame(() => {
      this.scheduled = null;
      this.frame();
    });
  }

  // Frame.

  private frame(): void {
    if (this.disposed) return;
    if (!(this.cssW > 0) || !(this.cssH > 0)) {
      this.layerDirty = false;
      return;
    }
    if (this.spec?.kind === 'geomap') {
      this.layerDirty = false;
      this.geoFrame();
      return;
    }
    // The range morph: the camera's tweens and the reveal redraw the layer every frame.
    const ticking = this.ctl.animating;
    const landed = ticking && !this.ctl.tick(this.r.now());
    // Off screen, a follow's motion frames are not drawn: the landed frame is (ADR-0054).
    const st = this.statTween;
    const countsOn = st !== null && st.started && !st.at(this.r.now()).done;
    if (this.away && (this.ctl.followMoving || countsOn)) {
      this.layerDirty = true;
      this.schedule();
      return;
    }
    const counting = this.statTween?.started === true;
    if (ticking || counting || this.fade !== null) this.layerDirty = true;
    // A pointer on a moving plot: the crosshair reads the time under it each frame.
    if (ticking && this.ctl.pointer !== null) this.hoverDirty = true;
    // A state timeline's focused mark is read again where the glide lands (#873).
    if (landed && this.stateKeys.active) this.hoverDirty = true;
    // A bar chart in motion redraws its layer each frame, and once more where the motion lands.
    const barAnim = isCategorical(this.spec) && this.barMotion.animating(this.r.now());
    if (barAnim || this.barWasAnimating) this.layerDirty = true;
    this.barWasAnimating = barAnim;
    let glide: GlideView | null = null;
    // A refresh follow's motion frame draws its layer straight onto the visible canvas: no blit of
    // the layer cache per frame (ADR-0054). So do the frames after it that draw the layer (the
    // landed one); the cache is drawn again by the first frame that draws only the overlay.
    const moving = this.ctl.followMoving || this.statTween?.started === true;
    const direct = this.layerDirty && (moving || this.layerStale);
    if (this.layerStale && !direct) this.layerDirty = true;
    let blit = true;
    if (this.layerDirty) {
      this.layerDirty = false;
      const start = this.r.now();
      const was = this.model?.summary.plot;
      this.setModel(this.drawLayer(direct ? this.ctx : this.layerCtx));
      // The plot may move under a pointer, as when the labels get their font: another time is there then.
      const plot = this.model?.summary.plot;
      if (this.ctl.pointer !== null && (plot?.x !== was?.x || plot?.width !== was?.width))
        this.hoverDirty = true;
      this.layerStale = direct;
      blit = !direct;
      const end = this.r.now();
      if (this.model !== null) {
        try {
          performance.measure('chart-draw', {
            start,
            end,
            detail: {
              kind: this.model.summary.kind,
              series: this.model.summary.seriesShown,
              frame: this.init.id ?? null,
            },
          });
          performance.clearMeasures('chart-draw');
        } catch {
          // The User Timing API is optional: drawing does not depend on it.
        }
        // A refresh follow's motion (its glide, its value ease, a stat's count): the frame says what
        // it shows in `drawn` and holds its summary until the motion ends (ADR-0054), so no glide
        // frame renders the page.
        const s = this.model.summary;
        if (this.ctl.followMoving || this.statTween?.started === true) {
          glide = { fromMs: s.fromMs, toMs: s.toMs, valueAxis: s.valueAxis };
        } else {
          const key = JSON.stringify(s);
          if (key !== this.summaryKey) {
            this.summaryKey = key;
            this.emitSummary(s, this.moved);
          }
        }
        this.moved = glide !== null;
      }
      if (isCategorical(this.spec)) {
        const pick = this.barPick();
        this.gauge.drawn(pick?.gauge ?? null);
        this.bar.laidOut(pick);
        const key = this.gauge.pending;
        if (key !== null && pick !== null) {
          this.gauge.pending = null;
          this.bar.focusKey(pick, key);
        }
      }
      if (this.isHist()) this.hist.laidOut(this.histPick());
    }
    let hover = this.lastHover;
    if (this.hoverDirty) {
      this.hoverDirty = false;
      hover = this.currentHover();
      if (hover !== null || this.lastHover !== null) {
        this.lastHover = hover;
        this.emit('hover', hover);
      }
    }
    // #535: the emphasised series (the hovered line, else the host's) changed: the layer again.
    const emphasis = this.emphasisOf(hover);
    if (emphasis !== this.drawnEmphasis) {
      this.drawnEmphasis = emphasis;
      if (this.spec?.kind === 'line') {
        this.setModel(this.drawLayer(this.layerCtx));
        this.layerStale = false;
        blit = true;
      }
    }
    this.drawVisible(hover, blit);
    // Never at a zero size or disposed.
    this.presented(glide);
    const motion = this.ctl.animating || this.fade !== null || this.barWasAnimating;
    if (motion || this.statTween?.started === true) this.schedule();
  }

  /**
   * Emits `s` as `a11y`; `later` (the landed frame of a follow's motion, ADR-0054): in a task of its
   * own after this frame, so the page's render does not hold the landed frame's paint. A newer
   * summary replaces one still pending.
   */
  private emitSummary(s: FrameSummary, later: boolean): void {
    if (this.landing !== null) this.r.clearTimer(this.landing);
    this.landing = null;
    if (!later) {
      this.emit('a11y', s);
      return;
    }
    this.landing = this.r.setTimer(() => {
      this.landing = null;
      if (!this.disposed) this.emit('a11y', s);
    }, 0);
  }

  /** The bar chart's hovered (marked) bar changed: its emphasis eases in the next frames. */
  private syncBarHover(): void {
    const pick = this.barPick();
    const keys = pick === null ? [] : pick.bands.map((b) => b.key);
    if (this.barMotion.setHover(this.bar.markedKey(), keys, this.r.now())) this.invalidate();
  }

  private setModel(m: LayerModel | null): void {
    this.model = m;
    this.stageModel =
      m === null
        ? null
        : {
            plot: m.summary.plot,
            valueDomain: m.valueDomain,
            labelW: m.labelW,
            pickCount: m.pick?.ref.length ?? 0,
          };
  }

  /** The layer, onto `ctx`: the layer cache's, or the visible canvas's in a motion frame. */
  private drawLayer(ctx: Ctx2D): LayerModel | null {
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const colours = themeColours(this.theme);
    // A bar chart, a bar gauge, a pie and a histogram have no time axis: they draw without a
    // window (ADR-0028, ADR-0045).
    const noTime = isCategorical(this.spec) || this.spec?.kind === 'pie' || this.isHist();
    const v = this.ctl.view ?? (noTime ? { lo: 0, hi: 0 } : null);
    // The dim layer exists only while a line layer dims (ADR-0032).
    if (this.spec?.kind !== 'line') releaseScratch(this.dim);
    if (this.spec === null || this.data === null || v === null) {
      ctx.fillStyle = colours.background;
      ctx.fillRect(0, 0, this.cssW, this.cssH);
      return null;
    }
    const valueAxis = this.spec.kind === 'line' || this.spec.kind === 'bars';
    const m = drawLayer({
      ctx,
      spec: this.spec,
      data: this.data,
      window: { fromMs: v.lo, toMs: v.hi },
      setToMs: this.ctl.setToMs ?? v.hi,
      cssW: this.cssW,
      cssH: this.cssH,
      timeZone: this.init.timeZone,
      colours,
      valueRange: valueAxis ? this.ctl.valueView : null,
      band: this.spec.kind === 'stat' ? null : this.ctl.bandHold,
      // T02-011: the band is at least the widest compact label of the unit.
      minBand: this.spec.kind === 'stat' ? 0 : minValueBand(ctx, axisUnitOf(this.spec)),
      events: this.events,
      selection: this.selection,
      emphasis: this.drawnEmphasis,
      dpr: this.dpr,
      scratch: this.dim,
      reveal: this.revealNow(v),
      stat: this.statNow(),
      // A pie's wedge patterns (T22-004), tiled once per name, ink and DPR.
      pattern: (name) => this.tiles.get(ctx, name, colours.patternInk, this.dpr),
      plain: this.r.media('(forced-colors: active)'),
      patterns: this.r.patterns(),
      gauge:
        this.spec.kind === 'bargauge' ? { scroll: this.gauge.offset, api: this.gaugeApi } : null,
      barMotion: isCategorical(this.spec)
        ? {
            grow: this.barMotion.grow(this.r.now()),
            alpha: (key) => this.barMotion.alphaOf(key, this.r.now()),
          }
        : null,
      tiles: this.tiles,
      panelId: this.init.panelId ?? this.init.id ?? '',
      histogram: this.isHist() ? { tiles: this.tiles, selected: this.hist.selected() } : null,
    });
    // The value tween is drawn as an auto axis: it is not a pin.
    const va = m.summary.valueAxis;
    if (va === null || !this.ctl.valueMorphing) return m;
    return { ...m, summary: { ...m.summary, valueAxis: { ...va, manual: false } } };
  }

  /**
   * A stat's refresh motion from what is on screen to `data`'s number and its sparkline's range over
   * the follow's target window; started at once unless the follow is held (the pointer on the
   * tile), then by `followed`. Null: nothing to count (no drawn number, the same one, or a mapped one).
   */
  private statMotion(data: FrameData): StatTween | null {
    let from: StatShown | undefined = this.statTween?.at(this.r.now()).shown ?? this.model?.stat;
    const w = this.ctl.baseWindow;
    if (from === undefined || w === null) return null;
    const tile = data.kind === 'stats' ? data.tiles[0] : undefined;
    const first =
      data.kind === 'series'
        ? data.series[0]
        : tile?.spark != null
          ? { key: tile.key, labels: tile.labels, ...tile.spark }
          : undefined;
    const to: StatShown = {
      value: statValue(data),
      spark: first === undefined ? null : sparkRange(first, w),
    };
    // From one mapped value to another there is nothing to count (T28-005): the new text shows at once.
    const { spec } = this;
    if (spec?.kind === 'stat' && tile !== undefined) {
      const { mappings } = formatOf(spec.fieldFormat, tile.key, spec.unit);
      if ([from.value, to.value].some((v) => mappingOf(v, mappings) !== null))
        from = { ...from, value: to.value };
    }
    const t = StatTween.of(from, to);
    if (t !== null && !this.ctl.followHeld) t.start();
    return t;
  }

  /** A stat's motion at this frame, or null once it ended (which clears it). */
  private statNow(): StatShown | null {
    const t = this.statTween;
    if (t === null || this.spec?.kind !== 'stat') return null;
    const a = t.at(this.r.now());
    if (a.done) {
      this.statTween = null;
      return null;
    }
    return a.shown;
  }

  /** The reveal at this frame, or null once it ended (which clears it). */
  private revealNow(v: { lo: number; hi: number }): LineReveal | null {
    const f = this.fade;
    if (f === null || this.spec?.kind !== 'line') return null;
    const a = revealAt(this.r.now() - f.startMs, f.sweepMs);
    if (a.done) {
      this.fade = null;
      return null;
    }
    const plot = this.model?.summary.plot;
    if (plot === undefined || !(v.hi > v.lo)) return null;
    const x = a.sweep < 1 ? plot.x + a.sweep * plot.width : Infinity;
    return { x, head: a.sweep < 1, prev: f.prev, prevAlpha: a.prevAlpha };
  }

  /** The layer cache blitted (`blit`; else the layer was drawn here), then the overlay. */
  private drawVisible(hover: HoverEvent | null, blit: boolean): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (blit) ctx.drawImage(this.layer, 0, 0, this.cssW, this.cssH);
    if (this.model === null) return;
    const bar = this.barPick();
    const hist = this.histPick();
    if (bar !== null) drawBarOverlay(ctx, bar, themeColours(this.theme), this.bar.overlay());
    else if (hist !== null)
      drawHistOverlay(ctx, hist, themeColours(this.theme), this.hist.overlay());
    else {
      const dot = this.oneDot ? dotOf(hover, this.hostEmphasis) : undefined;
      drawOverlay(ctx, this.model, themeColours(this.theme), hover, this.ctl.box(), dot);
    }
  }

  /** The emphasised series (#535): the pointer's hovered line (with one dot the nearest too), else the host's. */
  private emphasisOf(hover: HoverEvent | null): string | null {
    if (this.oneDot) return dotOf(hover, this.hostEmphasis) ?? this.hostEmphasis;
    const lane = hover !== null && 'lane' in hover ? hover.lane : undefined;
    return lane ?? this.hostEmphasis;
  }

  private currentHover(): HoverEvent | null {
    const m = this.model;
    const v = this.ctl.view;
    if (m === null || v === null) return null;
    // A state timeline: the pointer's segment, else the keyboard's focused mark (T21 §4.2).
    if (m.pick?.kind === 'stateTimeline' && this.ctl.pointer === null && this.stateKeys.active) {
      const h = this.stateKeys.hover(m.pick, this.ahead());
      // Its row or its time has gone: what it held goes on.
      if (h === null) this.ctl.releaseFollow();
      return h;
    }
    return hoverAt(m, v, this.ctl.keyIndex, this.ctl.pointer);
  }

  /** The window the view is on its way to: a held refresh waits to go there, or a glide runs; else null. */
  private ahead(): TimeWindow | null {
    return this.ctl.followHeld || this.ctl.animating ? this.ctl.baseWindow : null;
  }

  /** A key on a state timeline (T21-005, T21-009): false for any other kind or key. */
  private stateKey(e: KeyboardEvent): boolean {
    const pick = this.model?.pick;
    if (this.spec?.kind !== 'stateTimeline' || pick?.kind !== 'stateTimeline') return false;
    const r = this.stateKeys.key(e, pick, this.ahead());
    if (!r.taken) return false;
    this.hoverDirty = true;
    this.schedule();
    if (r.select !== null) this.emit('select', r.select);
    return true;
  }

  /** The bar chart's pick model, or null when this frame is not a drawn bar chart. */
  private barPick(): BarPick | null {
    const pick = this.model?.pick;
    return isCategorical(this.spec) && pick?.kind === 'barchart' ? pick : null;
  }
}
