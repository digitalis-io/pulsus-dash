/**
 * `<ChartFrame>`: one chart on one `<canvas>`, drawn by the engine behind the ADR-0014 §3 seam
 * (plan #58 §4.2). The component owns the semantic side: the Context (brush → URL), validation,
 * the DOM tooltip, the notices, the summary label and the keyboard crosshair slider. The engine
 * owns scales, marks, picking and the brush gesture. The canvas is created for the frame's lifetime,
 * so a later `transferControlToOffscreen()` (#68) survives StrictMode re-mounts.
 *
 * Camera (#93, ADR-0020): the engine previews zoom and pan and reports one `commit` per gesture. A
 * committed window becomes the Context window (one history entry, as the brush); a committed value
 * range is this component's pin, passed back to the engine in the spec (`valueRange`) until it is
 * reset (Reset Y axis, a fit commit), the kind or unit changes, or the chart unmounts.
 *
 * Threshold labels (#64 Part B §3.9.1, ADR-0022): every label the engine truncated or gathered into
 * an overflow chip gets a focusable target over the canvas, at least 24 × 24 px (T08-010), whose
 * tooltip and accessible name are the full text; the summary label lists every threshold.
 *
 * Event markers (#64 Part C §3.7, ADR-0023): the caller's `events` go to the engine, which draws
 * them and reports each label box; every box gets a focusable target over the canvas, at least
 * 24 × 24 px and kept inside the frame (T08-010), whose tooltip and accessible name list its events
 * with their kind and time; the summary label counts the events in view.
 *
 * Bar chart (ADR-0028, ADR-0029, plan #173 Part 2 §4.4, Part 3a §3.2): no crosshair slider; the key
 * target is the mirror listbox (`BarList`), whose active option follows a keyboard `mark` and whose
 * options are selected from the page selection. The engine's `mark` shows `MarkTooltip` beside the
 * bar, with the caller's `markLines`; its `pick` goes to `onPick` with the listbox as the focus to
 * return to; the summary label counts the bars. The coverage meter (`CategoryChart`) replaces the
 * truncation notice.
 *
 * Readiness (#90, ADR-0019): the caller's `pending` shows over the frame until the engine reports,
 * with `drawn`, a complete draw at the size last applied; every resize, kind change and new frame
 * resets it. A new `fill` frame is sized at once from the caller's `sizeMemo` (the host's last
 * non-empty size), so a re-created frame draws in its first animation frame.
 */
import {
  useCallback,
  useContext,
  useId,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { Focusable } from 'react-aria-components';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import { emptyFrameData, validateFrameData } from '../data/frames';
import type {
  CategoryRow,
  ChartFrame as EngineFrame,
  ColourSource,
  EventMarker,
  FrameData,
  FrameSummary,
  HoverEvent,
  MarkEvent,
  PickEvent,
  PlotRect,
  SelectEvent,
  TimeMotion,
  TimeWindow,
  ValueRange,
  View3dState,
  VisSpec,
} from '../engine/api';
import { View3DButton } from '../panels/View3DButton';
import type { Chart3DWorkspaceProps } from './Chart3DWorkspace';
import { noteClose3d, whenIdle } from './close3d';
import { ModalDialog } from '../kit/Dialog';
import { LoadFailed } from '../kit/LoadFailed';
import { useReturnFocus } from '../kit/returnFocus';
import { BarsNote, BarsNoteContext, useBarsNote, useReportBars } from './barsNote';
import { View3dSlotContext, type View3dEntry } from './view3dSlot';
import type { ComparisonLayer } from '../data/frames';
import { ChartUnsupportedError } from '../engine/canvas2d/Canvas2DEngine';
import { FOLLOW_HOLD_MS, sameKeys } from '../engine/controller/morph';
import { ChartEngineContext } from '../engine/index';
import { sameButSeries } from '../engine/specSeries';
import { formatTime, unitLabel } from '../i18n/format';
import { t } from '../i18n/t';
import { BeforeDrawContext } from './beforeDraw';
import { useSelection } from '../inspector/host';
import type { InspectorTarget } from '../inspector/types';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Tooltip } from '../kit/Tooltip';
import { FollowGateContext, type FollowGateKey } from '../state/followGate';
import { useFollowing, type ResolvedWindow } from '../state/followWindow';
import { useTimeZone } from '../state/timeZone';
import { useTimeContext } from '../state/useTimeContext';
import { motion, size, space } from '../styles/tokens';
import { useResolvedTheme } from '../theme/useResolvedTheme';
import { BandList, ColourBar } from './ColourBar';
import { BAR_MIN_PLOT, barModel, colourScaleOf, sameScale, type ColourScale } from './colourScale';
import stateStyles from '../theme/stateEncoding.module.css';
import styles from './ChartFrame.module.css';
import { ChartTooltip, stackedRows, stackSides } from './ChartTooltip';
import { hasOwnStyles, swatchShapes, withoutFill } from '../vis/style';
import { BarList } from './BarList';
import { BinList } from './BinList';
import { MarkTooltip } from './MarkTooltip';
import { useValueGrab } from './valueGrab';
import { useWheelHint } from './WheelHint';
import { useFixedViewHint } from './FixedViewHint';
import {
  axisNoteText,
  barsDrawn,
  hoverSpan,
  crosshairText,
  emphasisKey,
  hasCard,
  eventText,
  issueText,
  lanesText,
  sortedRows,
  spanText,
  summaryLabel,
  tooltipLeft,
  valueUnit,
} from './chartText';
import { geoTooltip, hoverItemOf, statTarget, targetOf } from './inspectTarget';
import { StatTiles } from './StatTiles';
import { formatOf } from '../vis/fieldFormat';
import { arcHidden, gaugeTileRects, unjudgedText } from '../engine/canvas2d/gaugeTiles';
import { laneNames } from '../vis/laneNames';
import { tooltipOf, withoutTooltip } from '../vis/tooltip';
import { namedHover, seriesNames } from '../vis/legendFormat';
import { useAreaAllowed, useGlowAllowed } from './useAreaAllowed';
import { useStateMembers } from './useStateMembers';
import { BOTTOM, laneBandOf, marksTime } from '../engine/canvas2d/layout';
import { FOLLOW_TAU_MS, glideTo } from './glide';
import { useReadout } from './readout';
import {
  noteCut,
  NO_ANSWER_SETTLE_MS,
  REFRESH_LOAD_HOLD_MS,
  sendWindow,
  type PendingRefresh,
} from './refreshFollow';
import { reducedMotion } from '../theme/motion';

/** The geomap tooltip's offset from the pointer, CSS px. */
const GEO_TIP_GAP = 12;

/** `min,max,manual|auto` of the drawn value axis (#173 Part 3b §3.1); none without one. */
function valueAxisAttr(s: Pick<FrameSummary, 'valueAxis'> | null): string | undefined {
  const a = s?.valueAxis ?? null;
  return a === null
    ? undefined
    : `${String(a.min)},${String(a.max)},${a.manual ? 'manual' : 'auto'}`;
}

/** Before the engine reports: 2D, not available. */
const NO_3D: View3dState = Object.freeze({ available: false, view: '2d', p: 0 });

/**
 * The comparison layers' state in 3D (plan §4.5): the notice, and which lanes draw (`ribbon` until
 * both settle and while none is ready, else lane 0 and the ready ones), as the engine decides.
 */
export function comparisonNotice(
  v: View3dState,
  data: FrameData,
): { text?: string; lanes: string } | null {
  if (v.view !== '3d' || data.kind !== 'series' || data.comparison === undefined) return null;
  const layers: readonly ComparisonLayer[] = data.comparison;
  if (layers.length === 0) return null;
  const loading = layers.some((l) => l.state === 'loading');
  const ready = layers.filter((l) => l.state === 'ready');
  const failed = layers.filter((l) => l.state === 'failed');
  const lanes =
    loading || ready.length === 0
      ? 'ribbon'
      : `lanes:${['0', ...ready.map((l) => (l.offset === '1d' ? '1' : '2'))].join(',')}`;
  if (loading) return { text: t('chart.compareLoading'), lanes };
  if (failed.length === layers.length) {
    return { text: t('chart.compareAllFailed', { reason: failed[0]?.reason ?? '' }), lanes };
  }
  const f = failed[0];
  if (f !== undefined) {
    const offset = f.offset === '1d' ? '−1d' : '−7d';
    return { text: t('chart.compareFailed', { offset, reason: f.reason ?? '' }), lanes };
  }
  return { lanes };
}

export interface FrameSize {
  readonly width: number;
  readonly height: number;
}

/**
 * What the overlay takes of the presses on the chart (#793): it is asked at the point, CSS px of the frame,
 * when a pointer goes up where it went down (`touch`: a finger, which hides what it points at), and true ends the press there. No DOM target lies over the
 * plot for it, as that would swallow a drag, which stays the chart's.
 */
export interface OverlayNote {
  readonly text: string;
  /** What a press does; null: nothing. */
  readonly hint: string | null;
  /** The class of its state's colour. */
  readonly className: string;
  /** Where its thing lies, CSS px of the frame. */
  readonly xCss: number;
  readonly yCss: number;
  /** The pointer is on it: else, when a key chose it, the pointer's values elsewhere come first. */
  readonly pointed: boolean;
}

export interface PressClaim {
  current: ((x: number, y: number, touch: boolean) => boolean) | null;
  /** Says it in the chart's own card, over its values if it has any: never a second card. Null: nothing. */
  readonly say: (note: OverlayNote | null) => void;
  /**
   * Shows what a press opened over the chart, in the overlay's box; null: closes it. The frame holds it, as the
   * overlay itself goes while a refresh is read. A new press on the chart closes it.
   */
  readonly open: (popup: ReactNode) => void;
}
/** A press that travels as far is a drag (the engines' own bound). */
const PRESS_PX = 4;
/** A finger's: as far as a browser still sees a tap, which the chart takes (#871). */
const TAP_PX = 16;

export interface ChartFrameProps {
  readonly spec: VisSpec;
  readonly data: FrameData;
  /** The frame's 3D view changed (ADR-0044): the host runs the comparison layers in 3D. */
  readonly onView3d?: (s: View3dState) => void;
  /** The colour scale it shows changed (T30-007): the legend's swatches follow it. */
  readonly onColourScale?: (s: ColourScale | null) => void;
  /** Fill the parent's height (board panels, full screen) instead of the fixed chart height. */
  readonly fill?: boolean;
  /** Shown over the frame until the engine has drawn it at its current size (#90). */
  readonly pending?: ReactNode;
  /** The host's last non-empty observed size, kept by the caller across unmounts (#90). */
  readonly sizeMemo?: { current: FrameSize | null };
  /** Event markers on the time axis (ADR-0023); absent = none. */
  readonly events?: readonly EventMarker[];
  /**
   * A click on a mark or Enter/Space on the crosshair (T25-005): the target, how it was chosen and
   * where focus returns when the Inspector closes. Absent without an Inspector host.
   */
  readonly onInspect?: (
    t: InspectorTarget,
    source: 'pointer' | 'keyboard',
    returnFocus: HTMLElement | null,
  ) => void;
  /** A click on the plot with no mark under it: clears the selection (T25 §4.2). */
  readonly onEmptyClick?: () => void;
  /** Barchart: a click on a bar or on no bar, or a brush (ADR-0028, ADR-0029). */
  readonly onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
  /**
   * Histogram (ADR-0045): a click on a bin or on no bin, Enter or Space on a bin, or a value brush
   * (an `xRange` item), with the bin listbox as the focus to return to. Absent: ignored.
   */
  readonly onBinSelect?: (e: SelectEvent, returnFocus: HTMLElement | null) => void;
  /** A gauge's or bullet's Shift+arrow brush over tiles (T22-034): the keys selected. */
  readonly onBrushKeys?: (keys: readonly string[]) => void;
  /** Barchart: the tooltip's lines for a row (plan #173 Part 3a §3.5); absent = none. */
  readonly markLines?: (row: CategoryRow) => readonly string[];
  /**
   * The engine frame after it is created, and null before it is disposed (ADR-0027; plan #234
   * Part 3 §3.2): the geomap host subscribes to its geo events.
   */
  readonly onFrame?: (f: EngineFrame | null) => void;
  /** Each a11y summary, after this frame's own state (plan #234 Part 3 §4.4a). */
  readonly onSummary?: (s: FrameSummary) => void;
  /** `geo`: the host div is the map's plot surface and key target (T24 §5.14); default `chart`. */
  readonly surface?: 'chart' | 'geo';
  /** Spans of held data not fresh for the view (#304 §4.3): hatched over the plot. */
  readonly stale?: readonly TimeWindow[];
  /**
   * A DOM layer over a line's or a bars' plot, placed from the latest summary as the stale hatch
   * is (#673 §3.4, T27-013 (d)): an alert line and its handle, a display threshold's handle. In 2D
   * only; never drawn by the renderer.
   */
  readonly overlay?: (s: FrameSummary, claim: PressClaim) => ReactNode;
  /**
   * A time window of the chart's own instead of the page's (the backtest's window, #673 §4.1a):
   * the time axis shows it, a gesture never moves the page's window, and the page's refreshes do
   * not hold the frame. Absent: the page's (`useTimeContext`).
   */
  readonly window?: TimeWindow;
  /** Each crosshair hover and its end (null): the legend shows the hovered values. */
  readonly onHover?: (h: HoverEvent | null) => void;
  /**
   * A line chart's series emphasised from outside (#535): the legend row under the pointer; its
   * line is drawn as a hovered one. Absent or null = none.
   */
  readonly emphasis?: string | null;
  /**
   * The series a line chart's own hover emphasises changed (#535): the line under the pointer, or
   * the keyboard crosshair's row; null when none. The legend highlights its row.
   */
  readonly onEmphasis?: (key: string | null) => void;
  /**
   * The panel's legend name template (#204): the tooltip, the crosshair text and the Inspector
   * name each series by it; absent or null = the full label set.
   */
  readonly legendFormat?: string | null;
  /** Its tooltip has the time and the rows alone (`ChartTooltip`). */
  readonly plainTooltip?: boolean;
  /**
   * A new answer for the window is loading (default false). After a refresh's `follow` (also the
   * follow to the same window that a fixed range's refresh sends) the data shown meanwhile (the
   * previous answer, a partial fill) is held back, so the chart glides once, with the answer.
   */
  readonly fetching?: boolean;
  /**
   * The board panel (T21 §5): a state timeline's run ids and member lists are unique per panel, and
   * the panel's resolver answers the Inspector's "+k more" (T25-011); absent off a board.
   */
  readonly panelId?: string;
  /**
   * The 3D view (owner decision 2026-11-30; T27 §4.3): `modal` (the default) opens the 3D
   * workspace, a modal over the page with this frame's data, from the 3D button or `T`; the frame
   * itself stays 2D. `inline` morphs in place (the dev gallery's 3D set). `workspace`: this frame
   * is the workspace's chart.
   */
  readonly view3dMode?: 'modal' | 'inline' | 'workspace';
}

/** The workspace chart's link to its modal (`view3dMode: 'workspace'`). */
interface Workspace3d {
  /**
   * A close was asked (owner decision 2026-12-01): the modal is already going; the frame stops
   * drawing at once (`freeze`) and is torn down in idle time once the modal is gone.
   */
  readonly closing: boolean;
  /** The look the workspace's toggle chose. */
  readonly look: 'waterfall' | 'perspective';
  /** The source its Colour control chose (T30 §4.3): the spec's `colourBy.d3`; null: the spec's. */
  readonly colour?: ColourSource | null;
  /** How the lane labels lie (the workspace's "Labels" option). */
  readonly labels: 'along' | 'facing';
}

/** What the body adds to the public props: the workspace link, the panel's opener. */
interface BodyProps extends ChartFrameProps {
  readonly workspace?: Workspace3d;
  /** `modal`: the 3D button and `T` open the workspace from this frame's host (or the slot's origin). */
  readonly onOpen3d?: (origin: Element | null) => void;
}

interface HoverState {
  readonly hover: HoverEvent | null;
  /** The selected row of `sortedRows` (keyboard). */
  readonly selected: number;
}

/** The value-axis pin (#93) and the kind and unit it was made for. */
interface Pin {
  readonly key: string;
  readonly range: ValueRange;
}

const px = (n: number): string => `${String(n)}px`;

/** No events: one frozen value, so an absent prop never changes. */
const NO_MARKERS: readonly EventMarker[] = Object.freeze([]);

/**
 * A held span not fresh for the view (#304 §4.3, PRF-026's subtle hatching): its part of the plot,
 * from the latest summary's plot and window, placed through CSSOM (no inline styles, T01-010).
 */
function StaleSpan({ box }: { box: PlotRect }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.style.left = px(box.x);
    el.style.top = px(box.y);
    el.style.width = px(box.width);
    el.style.height = px(box.height);
  }, [box]);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-stale-span=""
      className={cx(styles['stale'], stateStyles['staleHatch'])}
    />
  );
}

/** Each stale span clipped to the plot, as boxes; [] without a summary. */
function staleBoxes(s: FrameSummary | null, spans: readonly TimeWindow[]): PlotRect[] {
  if (s === null || spans.length === 0 || !(s.toMs > s.fromMs)) return [];
  const x = (t: number): number => s.plot.x + ((t - s.fromMs) / (s.toMs - s.fromMs)) * s.plot.width;
  const out: PlotRect[] = [];
  for (const w of spans) {
    const x0 = x(Math.max(w.fromMs, s.fromMs));
    const x1 = x(Math.min(w.toMs, s.toMs));
    if (x1 > x0) out.push({ x: x0, y: s.plot.y, width: x1 - x0, height: s.plot.height });
  }
  return out;
}

const NO_STALE: readonly TimeWindow[] = Object.freeze([]);

/** A chart with its own window commits no time move to the page. */
const NO_DISPATCH = (): void => undefined;

/**
 * The focusable target over a clipped threshold label: its tooltip and accessible name are the
 * full text. Placed through CSSOM (no inline styles: CSP style-src, T01-010).
 */
function ThresholdHit({ box, text }: { box: PlotRect; text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const r = hitRect(box);
    el.style.left = px(r.x);
    el.style.top = px(r.y);
    el.style.width = px(r.width);
    el.style.height = px(r.height);
  }, [box]);
  return (
    <Tooltip label={text}>
      <Focusable>
        <span
          ref={ref}
          // A clipped label's full text, by keyboard (T08-010).
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          role="img"
          aria-label={text}
          data-threshold-hit=""
          className={cx(styles['thresholdHit'])}
        />
      </Focusable>
    </Tooltip>
  );
}

/**
 * The focusable target over an event label box (ADR-0023): its tooltip and accessible name are
 * every event in the box. At least the minimum target size and kept inside the frame (`host`), so
 * a box without text at a plot edge stays reachable (T08-010). Placed through CSSOM.
 */
function EventHit({
  box,
  x,
  text,
  host,
}: {
  box: PlotRect;
  x: number;
  text: string;
  host: RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const r = hitRect(box);
    const w = host.current?.clientWidth ?? 0;
    const h = host.current?.clientHeight ?? 0;
    const left = w > 0 ? Math.min(Math.max(0, r.x), Math.max(0, w - r.width)) : r.x;
    const top = h > 0 ? Math.min(Math.max(0, r.y), Math.max(0, h - r.height)) : r.y;
    el.style.left = px(left);
    el.style.top = px(top);
    el.style.width = px(r.width);
    el.style.height = px(r.height);
  }, [box, host]);
  return (
    <Tooltip label={text}>
      <Focusable>
        <span
          ref={ref}
          // The events of a marker label, by keyboard (T08-010).
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          role="img"
          aria-label={text}
          data-event-hit=""
          data-event-x={x}
          className={cx(styles['eventHit'])}
        />
      </Focusable>
    </Tooltip>
  );
}

/** A threshold label's box grown to at least the minimum target size about its centre (T08-010). */
function hitRect(b: PlotRect): PlotRect {
  const width = Math.max(b.width, size['target-min']);
  const height = Math.max(b.height, size['target-min']);
  return {
    x: b.x + b.width / 2 - width / 2,
    y: b.y + b.height / 2 - height / 2,
    width,
    height,
  };
}

/** Diagnostic frame ids (`f1`, `f2`, …): `data-frame-id` and the `chart-draw` measures' `frame`. */
let frameSeq = 0;

/** The props without the panel's size memo (the workspace's chart has its own size). */
function withoutSizeMemo(p: ChartFrameProps): ChartFrameProps {
  const rest = { ...p };
  delete rest.sizeMemo;
  return rest;
}

/**
 * How the 3D lane labels lie, the user's last choice this session (owner decision 2026-11-30): a
 * view preference, never saved with a board.
 */
let laneLabelsChoice: 'along' | 'facing' = 'along';

/** Each panel's 3D look chosen this session (owner decision 2026-11-30), by panel id or title. */
const looks = new Map<string, 'waterfall' | 'perspective'>();

/** Each panel's 3D colour source chosen this session (T30 §4.3), by panel id or title. */
const colours = new Map<string, ColourSource>();

/**
 * The 3D colour source a chart's workspace opens in (T30 §4.3): the panel's last choice this
 * session, else its resolved 3D source; null for a chart without one (no Colour control).
 */
export function initialColour(p: ChartFrameProps): ColourSource | null {
  if (p.spec.kind !== 'line' || p.spec.colourBy === undefined) return null;
  return colours.get(p.panelId ?? p.spec.title) ?? p.spec.colourBy.d3;
}

/**
 * The 3D look a chart opens in: the panel's last choice this session, else Perspective for 16
 * lanes or fewer and the Waterfall above (owner decision 2026-11-30).
 */
export function initialLook(p: ChartFrameProps): 'waterfall' | 'perspective' {
  const kept = looks.get(p.panelId ?? p.spec.title);
  if (kept !== undefined) return kept;
  const lanes = p.data.kind === 'series' ? p.data.series.length : 0;
  return lanes <= 16 ? 'perspective' : 'waterfall';
}

/** The 3D workspace, loaded as it first opens (its own chunk). */
export const workspaceLoader = chunkLoader(async () => {
  const m = await import('./Chart3DWorkspace');
  return m.Chart3DWorkspace;
});

/** The workspace; if it fails to load, a dialog in its place says so, with Retry (#769). */
function LazyWorkspace(p: Chart3DWorkspaceProps) {
  const chunk = useChunk(workspaceLoader);
  useReturnFocus();
  if (chunk.kind === 'loading') return null;
  if (chunk.kind === 'ready') {
    const Workspace = chunk.value;
    return <Workspace {...p} />;
  }
  return (
    <ModalDialog
      title={p.title}
      isOpen={p.isOpen}
      origin={p.origin}
      onOpenChange={(open) => {
        if (!open) p.onBack();
      }}
    >
      <LoadFailed
        load={chunk}
        onClose={() => {
          p.onBack();
        }}
      />
    </ModalDialog>
  );
}

/** The longest a closed 3D workspace stays mounted: its shrink (`motion.zoom-close`) and a frame. */
const CLOSE_UNMOUNT_MS = motion['zoom-close'] + 40;

/**
 * A chart (ADR-0014 §3): its frame, and with the 3D view in a modal (the default, owner decision
 * 2026-11-30) the 3D workspace that opens from it.
 */
export function ChartFrame(props: ChartFrameProps) {
  const [open3d, setOpen3d] = useState(false);
  const [mounted3d, setMounted3d] = useState(false);
  const origin = useRef<Element | null>(null);
  // A closed workspace goes once its shrink has played (owner decision 2026-12-01): unmounted by
  // then even if the exit animation's end never arrives (a busy page), never waiting on the engine.
  useEffect(() => {
    if (open3d || !mounted3d) return;
    const id = window.setTimeout(() => {
      setMounted3d(false);
    }, CLOSE_UNMOUNT_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [open3d, mounted3d]);
  if ((props.view3dMode ?? 'modal') !== 'modal') return <ChartFrameBody {...props} />;
  return (
    <>
      <ChartFrameBody
        {...props}
        onOpen3d={(host) => {
          origin.current = host;
          setMounted3d(true);
          setOpen3d(true);
        }}
      />
      {mounted3d && (
        <LazyWorkspace
          title={props.spec.title === '' ? t('chart.view3d') : props.spec.title}
          isOpen={open3d}
          initialLook={initialLook(props)}
          onLook={(l) => {
            looks.set(props.panelId ?? props.spec.title, l);
          }}
          initialColour={initialColour(props)}
          thresholds={
            props.spec.kind === 'line' &&
            (props.spec.thresholds ?? []).some((l) => Number.isFinite(l.value))
          }
          onColour={(c) => {
            colours.set(props.panelId ?? props.spec.title, c);
          }}
          initialLabels={laneLabelsChoice}
          onLabels={(l) => {
            laneLabelsChoice = l;
          }}
          origin={() => origin.current}
          onBack={() => {
            setOpen3d(false);
          }}
          chart={(closing, look, labels, colour) => (
            <ChartFrameBody
              {...withoutSizeMemo(props)}
              fill
              view3dMode="workspace"
              workspace={{
                closing,
                look,
                colour,
                labels,
              }}
            />
          )}
        />
      )}
    </>
  );
}

function ChartFrameBody({
  spec,
  data,
  fill = false,
  pending,
  sizeMemo,
  events = NO_MARKERS,
  onInspect,
  onEmptyClick,
  onPick,
  onBinSelect,
  onBrushKeys,
  markLines,
  onFrame,
  onSummary,
  stale = NO_STALE,
  overlay,
  window: ownWindow,
  onHover,
  emphasis = null,
  onEmphasis,
  surface = 'chart',
  legendFormat = null,
  plainTooltip = false,
  fetching = false,
  onView3d,
  onColourScale,
  panelId,
  view3dMode = 'modal',
  workspace,
  onOpen3d,
}: BodyProps) {
  const engine = useContext(ChartEngineContext);
  const gate = useContext(FollowGateContext);
  const before = useContext(BeforeDrawContext);
  const beforeRef = useRef(before);
  useLayoutEffect(() => {
    beforeRef.current = before;
  }, [before]);
  const [gateKey] = useState<FollowGateKey>(() => ({}));
  const page = useTimeContext();
  // An own window (#673): fixed, untouched by the page's gestures and refreshes.
  const win = ownWindow ?? page.window;
  const refreshEpoch = ownWindow === undefined ? page.refreshEpoch : 0;
  const dispatch = ownWindow === undefined ? page.dispatch : NO_DISPATCH;
  const from = ownWindow === undefined ? page.search.from : String(ownWindow.fromMs);
  const to = ownWindow === undefined ? page.search.to : String(ownWindow.toMs);
  const following = useFollowing();
  const tz = useTimeZone();
  const theme = useResolvedTheme();
  const issue = useMemo(() => validateFrameData(spec, data), [spec, data]);
  const frameData = useMemo(() => {
    if (issue !== null) return emptyFrameData(spec);
    // ADR-0039: under reduced motion the crossfade is stripped before the engine sees it.
    if (data.kind === 'series' && data.transition !== undefined && reducedMotion()) {
      const cut: FrameData = {
        kind: 'series',
        series: data.series,
        ...(data.fit === undefined ? {} : { fit: data.fit }),
      };
      return cut;
    }
    return data;
  }, [issue, data, spec]);
  // The shown series names by key (#204); null without a template.
  const names = useMemo(() => seriesNames(frameData, legendFormat), [frameData, legendFormat]);
  const { fromMs, toMs } = win;
  // The window, refresh epoch and stale spans of the data the frame was last given. A refresh's
  // follow holds the answer on screen until its own is in (ADR-0048): meanwhile the spans shown are
  // those of that data, so a refresh never flashes the stale hatch. A load that ends with no fresh
  // data (a failed refresh) gives the frame its data again, and the hatch then shows.
  const [held, setHeld] = useState<{
    fromMs: number;
    toMs: number;
    epoch: number;
    stale: readonly TimeWindow[];
  }>(() => ({ fromMs, toMs, epoch: refreshEpoch, stale }));
  // Under reduced motion as well (ADR-0055): the cut waits for its answer with the drawn one shown.
  const followPending =
    (following && (held.fromMs !== fromMs || held.toMs !== toMs)) || held.epoch !== refreshEpoch;
  const shownStale = followPending ? held.stale : stale;
  // The tile kinds (ADR-0051, ADR-0057): the stat, the gauge and the bullet draw tiles with a DOM
  // button over each, and no crosshair.
  const isStat = spec.kind === 'stat' || spec.kind === 'gauge' || spec.kind === 'bullet';
  // A bar chart has no crosshair: its bars report `mark` and `pick` (ADR-0028); so do a bar
  // gauge's rows (ADR-0047).
  const isBar = spec.kind === 'barchart' || spec.kind === 'bargauge';
  // A geomap's host div is its plot surface and key target (T24 §5.14): no crosshair or label targets.
  const isGeo = surface === 'geo';
  // A pie has no time axis: its wedges' DOM layer is the pie's own (`PieWedges`, #175).
  const isPie = spec.kind === 'pie';
  // A histogram has no time axis: its bins are its key target's options (ADR-0045).
  const isHist = spec.kind === 'histogram';
  const noCrosshair = isStat || isBar || isGeo || isPie || isHist;
  // The time charts have a 3D form (T27 §4.3; the other kinds with #404).
  const has3d = spec.kind === 'line' || spec.kind === 'bars' || spec.kind === 'heatmap';
  // A state timeline's keys move mark by mark in the engine (T21-005); its member lists (T25-011).
  const isState = spec.kind === 'stateTimeline';
  const members = useStateMembers(panelId);

  // The value-axis pin (#93): a kind or unit change drops it. Clearing it during render (React's
  // "adjust state during render") re-runs the render with no pin before any effect or paint, so a
  // later return to the old kind or unit starts unpinned.
  const pinKey = `${spec.kind}|${JSON.stringify(spec.unit)}`;
  const [pin, setPin] = useState<Pin | null>(null);
  if (pin !== null && pin.key !== pinKey) setPin(null);
  const valueRange = pin !== null && pin.key === pinKey ? pin.range : null;
  // ADR-0036 (§4.3): no area under forced colours or reduced transparency.
  const areaAllowed = useAreaAllowed();
  // The 3D lines' halo (owner decision 2026-11-30): none under forced colours.
  const glowAllowed = useGlowAllowed();
  // The 3D lanes' names (owner decision 2026-11-30): the legend's display names, else the short
  // names; only a frame that shows 3D itself (the workspace's, the gallery's) needs them.
  const labels3d = workspace?.labels ?? 'along';
  const lanes = useMemo(
    () => (view3dMode !== 'modal' && spec.kind === 'line' ? laneNames(frameData, names) : null),
    [view3dMode, spec.kind, frameData, names],
  );
  const nextSpec = useMemo<VisSpec>(() => {
    const valued =
      valueRange !== null && (spec.kind === 'line' || spec.kind === 'bars')
        ? { ...spec, valueRange }
        : spec;
    // Forced colours (`glowAllowed` false): no halo, and series colours in both views, the 2D
    // view's threshold bands in their patterns (T30-006).
    const glowed =
      valued.kind === 'line' && !glowAllowed
        ? {
            ...valued,
            glow: false,
            ...(valued.colourBy === undefined
              ? {}
              : {
                  colourBy: { ...valued.colourBy, d2: 'series' as const, d3: 'series' as const },
                  bandPatterns: valued.colourBy.d2 === 'thresholds',
                }),
          }
        : valued;
    const named =
      glowed.kind === 'line' && lanes !== null
        ? { ...glowed, laneNames: Object.fromEntries(lanes) }
        : glowed;
    // The workspace's "Labels" option (the default `along` is absent).
    const pinned =
      named.kind === 'line' && labels3d === 'facing' ? { ...named, laneLabels: labels3d } : named;
    // The workspace's Colour control (T30 §4.3): its source in 3D, a uniform-only change.
    const ws = workspace?.colour;
    const coloured =
      pinned.kind === 'line' && ws !== undefined && ws !== null && glowAllowed
        ? {
            ...pinned,
            colourBy: { ...(pinned.colourBy ?? { d2: 'series', axis: 'left' }), d3: ws },
          }
        : pinned;
    // T27-016 (#583): the tooltip is the host's (the card, the value text, the keys); a renderer
    // never sees it, so a tooltip-only change keeps the engine spec and with it the hover.
    const untipped = withoutTooltip(coloured);
    if (untipped.kind !== 'line' || areaAllowed) return untipped;
    // T27-003: and no styled fill either (ADR-0036 decision 5).
    const unshaded = untipped.area === true ? { ...untipped, area: false } : untipped;
    const { style, seriesStyle } = unshaded;
    return {
      ...unshaded,
      ...(style === undefined ? {} : { style: withoutFill(style) }),
      ...(seriesStyle === undefined || !hasOwnStyles(unshaded)
        ? {}
        : {
            seriesStyle: Object.fromEntries(
              Object.entries(seriesStyle).map(([k, s]) => [
                k,
                s.own === undefined ? s : { ...s, own: withoutFill(s.own) },
              ]),
            ),
          }),
    };
  }, [spec, valueRange, areaAllowed, glowAllowed, lanes, labels3d, workspace?.colour]);
  // An equal spec keeps its identity: a panel's run makes a new spec object on every load, and a
  // new spec is a layout input (it redraws the layer and drops the hover and a held follow).
  const [engineSpec, setEngineSpec] = useState(nextSpec);
  const sameSpec =
    engineSpec === nextSpec || JSON.stringify(engineSpec) === JSON.stringify(nextSpec);
  if (!sameSpec) setEngineSpec(nextSpec);

  const hostRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const resetRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<EngineFrame | null>(null);
  /** The window the frame has: an equal one is not sent again. */
  const sentRef = useRef<ResolvedWindow | null>(null);
  /** The data the frame has, and whether a follow was sent that its answer has not reached yet. */
  const shownRef = useRef<FrameData | null>(null);
  /** The spec the frame has. */
  const specRef = useRef<VisSpec | null>(null);
  const followRef = useRef(false);
  /** A refresh's window not sent yet: it goes with its answer (ADR-0055). */
  const pendingRef = useRef<PendingRefresh | null>(null);
  /** The pending refresh's hold timer (ADR-0055); null: none. */
  const holdRef = useRef<number | null>(null);
  /** A load that ended with no new answer, settling (ADR-0055); null: none. */
  const settleRef = useRef<number | null>(null);
  /** The board's gate, for the hold timer. */
  const gateRef = useRef(gate);
  useLayoutEffect(() => {
    gateRef.current = gate;
  }, [gate]);
  /** The refresh epoch the frame has seen: a refresh that moved no window moves it. */
  const epochRef = useRef(refreshEpoch);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // The latest inputs, for the mount effect and the event callbacks (not effect dependencies).
  const lastSummary = useRef<FrameSummary | null>(null);
  const latest = useRef({
    spec,
    engineSpec,
    pinKey,
    frameData,
    stale,
    refreshEpoch,
    fetching,
    names,
    from,
    to,
    fromMs,
    toMs,
    theme,
    dispatch,
    tz,
    events,
    onInspect,
    onEmptyClick,
    onPick,
    onBinSelect,
    onFrame,
    onSummary,
    onHover,
    onView3d,
  });
  useLayoutEffect(() => {
    latest.current = {
      spec,
      engineSpec,
      pinKey,
      frameData,
      stale,
      refreshEpoch,
      fetching,
      names,
      from,
      to,
      fromMs,
      toMs,
      theme,
      dispatch,
      tz,
      events,
      onInspect,
      onEmptyClick,
      onPick,
      onBinSelect,
      onFrame,
      onSummary,
      onHover,
      onView3d,
    };
  });
  // The page selection (T25-006): every frame draws it, the source included.
  const selection = useSelection();
  const eventsById = useMemo(() => new Map(events.map((e) => [e.id, e])), [events]);
  const selectedKeys = useMemo(() => new Set(selection?.keys ?? []), [selection]);

  const [summary, setSummary] = useState<FrameSummary | null>(null);
  const noteHost = useContext(BarsNoteContext);
  const ownNote = useBarsNote();
  useReportBars(noteHost ?? ownNote, spec.kind, summary, fetching);
  // ADR-0044 (#69 Part 1): the frame's 3D view, as its engine reports it.
  const [view3d, setView3d] = useState<View3dState>(NO_3D);
  // T30-002: the value axis's last auto domain, the value ramp's default (never the pin).
  const [autoAxis, setAutoAxis] = useState<{ min: number; max: number } | null>(null);
  const axisNow = summary?.valueAxis ?? null;
  if (
    axisNow !== null &&
    !axisNow.manual &&
    (autoAxis?.min !== axisNow.min || autoAxis.max !== axisNow.max)
  ) {
    setAutoAxis({ min: axisNow.min, max: axisNow.max });
  }
  // T30-007: the colour scale of each view's source; the tooltip and the legend take the one the
  // view is nearer (T30-004: across the morph, a bar shown at one end fades with its weight).
  const p3 = view3d.p;
  const scales = useMemo(() => {
    const s2 = colourScaleOf(engineSpec, '2d', summary, autoAxis, theme);
    const s3 = p3 > 0 ? colourScaleOf(engineSpec, '3d', summary, autoAxis, theme) : null;
    return { s2, s3 };
  }, [engineSpec, summary, autoAxis, theme, p3]);
  const colourScale = p3 < 0.5 ? scales.s2 : scales.s3;
  const colourBars = useMemo(() => {
    const { s2, s3 } = scales;
    if (p3 <= 0) return s2 === null ? [] : [{ scale: s2, weight: 1 }];
    if (p3 >= 1) return s3 === null ? [] : [{ scale: s3, weight: 1 }];
    if (sameScale(s2, s3) && s2 !== null) return [{ scale: s2, weight: 1 }];
    return [
      ...(s2 === null ? [] : [{ scale: s2, weight: 1 - p3 }]),
      ...(s3 === null ? [] : [{ scale: s3, weight: p3 }]),
    ];
  }, [scales, p3]);
  useEffect(() => {
    onColourScale?.(colourScale);
  }, [onColourScale, colourScale]);
  // The workspace (owner decision 2026-11-30): into 3D once its chart is drawn. A close (owner
  // decision 2026-12-01) never waits on it: the modal goes at once and the frame stops drawing.
  const opened3d = useRef(false);
  const ready3d = view3d.available && summary !== null;
  const closing3d = workspace?.closing === true;
  useEffect(() => {
    if (view3dMode !== 'workspace' || closing3d || opened3d.current || !ready3d) return;
    opened3d.current = true;
    frameRef.current?.setView3dStyle?.(workspace?.look ?? 'waterfall');
    frameRef.current?.setView('3d', 'morph');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the look at the morph's start.
  }, [view3dMode, closing3d, ready3d]);
  const look3d = workspace?.look ?? 'waterfall';
  useEffect(() => {
    if (view3dMode === 'workspace') frameRef.current?.setView3dStyle?.(look3d);
  }, [view3dMode, look3d]);
  const at2d = !view3d.available || (view3d.view === '2d' && view3d.p <= 0);
  /** The frame shows its 3D view (or is on its way): the summary names the lanes. */
  const in3d = !at2d;
  // The host's action row shows the 3D button (`view3dSlot`): this frame reports to it instead.
  const slot = useContext(View3dSlotContext);
  const slotted = slot !== null && view3dMode === 'modal';
  const openRef = useRef(onOpen3d);
  useEffect(() => {
    openRef.current = onOpen3d;
  });
  useEffect(() => {
    if (!slotted || !has3d) return;
    const entry: View3dEntry = {
      state: view3d,
      open: (origin) => {
        openRef.current?.(origin ?? hostRef.current);
      },
    };
    slot.set(entry);
    return () => {
      slot.set(null);
    };
  }, [slot, slotted, has3d, view3d]);
  useEffect(() => {
    if (!closing3d) return;
    frameRef.current?.freeze?.();
    // The frame reports no more 3D states: its host hears it is back in 2D (a board panel's
    // comparison layers, held while its chart is in 3D, end).
    latest.current.onView3d?.({ available: true, view: '2d', p: 0 });
  }, [closing3d]);
  const [{ hover: engineHover, selected }, setHoverState] = useState<HoverState>({
    hover: null,
    selected: 0,
  });
  // The engines name rows by their full label sets; the legend name template renames them (#204).
  const hover = useMemo(() => namedHover(engineHover, names), [engineHover, names]);
  // T27-016 (#583): the tooltip's mode and sort; the sort orders the card, the keyboard's rows,
  // the value text, the colour bar's caret and the 3D near lanes alike.
  const tip = tooltipOf(spec);
  // #535: the series this line chart's own hover emphasises (the line under the pointer, or the
  // keyboard crosshair's row), and the one the frame is asked to draw so besides its own pointer's
  // (the keyboard's row, else the legend's).
  const ownEmphasis =
    spec.kind === 'line' || (spec.kind === 'bars' && tip.mode === 'single')
      ? emphasisKey(hover, selected, tip.sort, tip.mode)
      : null;
  const askedEmphasis =
    spec.kind !== 'line' ? null : hover?.source === 'keyboard' ? ownEmphasis : emphasis;
  const emphasisRef = useRef(askedEmphasis);
  const onEmphasisRef = useRef(onEmphasis);
  useEffect(() => {
    onEmphasisRef.current = onEmphasis;
  });
  // Not a ref: the overlay is handed it while it renders.
  const [said, setSaid] = useState<OverlayNote | null>(null);
  const [popup, setPopup] = useState<ReactNode>(null);
  const [claim] = useState<PressClaim>(() => ({ current: null, say: setSaid, open: setPopup }));
  const press = useRef<{
    readonly id: number;
    readonly x: number;
    readonly y: number;
    /** The farthest that it went: a drag that comes back is one still. */
    far: number;
  } | null>(null);
  /** The overlay took this press: the engine's word of it is not another one. */
  const claimed = useRef(false);
  const [mark, setMark] = useState<MarkEvent | null>(null);
  const markRef = useRef<HTMLDivElement>(null);
  const geoTipRef = useRef<HTMLDivElement>(null);
  const barListId = useId();
  const [unsupported, setUnsupported] = useState(false);
  const wheelHint = useWheelHint();
  const showWheelHint = wheelHint.show;
  const fixedViewHint = useFixedViewHint();
  const showFixedViewHint = fixedViewHint.show;
  const ownSize = useRef<FrameSize | null>(null);
  const memo = sizeMemo ?? ownSize;
  // Drawn at its current size: `pending` hides. The ref skips redundant updates (hover redraws).
  const [drawn, setDrawn] = useState(false);
  const drawnRef = useRef(false);
  const kindRef = useRef(spec.kind);
  /** The selection for a frame created later (the mount effect reads it). */
  const selectionRef = useRef(selection);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const id = `f${String(++frameSeq)}`;
    host.dataset['frameId'] = id;
    const canvas = document.createElement('canvas');
    canvas.className = cx(styles['canvas']);
    if (isGeo) {
      // The surface (the host div) carries the map's name; the list reads its marks (T24-093).
      canvas.setAttribute('aria-hidden', 'true');
    } else {
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', latest.current.spec.title);
    }
    host.insertBefore(canvas, host.firstChild);
    canvasRef.current = canvas;
    let frame: EngineFrame;
    try {
      frame = engine.createFrame(canvas, {
        timeZone: tz,
        keyTarget: isGeo
          ? host
          : isBar || isHist
            ? listRef.current
            : isStat
              ? null
              : sliderRef.current,
        id,
        ...(panelId === undefined ? {} : { panelId }),
      });
    } catch (e) {
      canvas.remove();
      delete host.dataset['frameId'];
      if (!(e instanceof ChartUnsupportedError)) throw e;
      // Only trying to create the frame reveals a missing 2D context; the notice follows it.
      queueMicrotask(() => {
        setUnsupported(true);
      });
      return;
    }
    frameRef.current = frame;
    let size = { width: 0, height: 0 };
    let applied = false;
    /**
     * `sync`: from the observer, the DPR callback or the engine's frame callback, outside React's
     * commit, so the change shows before this frame's paint.
     */
    const setDrawnTo = (v: boolean, sync: boolean): void => {
      if (drawnRef.current === v) return;
      drawnRef.current = v;
      if (v) beforeRef.current?.drawn();
      if (sync) {
        flushSync(() => {
          setDrawn(v);
        });
      } else {
        setDrawn(v);
      }
    };
    const resize = (sync: boolean): void => {
      applied = true;
      // Setting the canvas size clears it, 0 × 0 included.
      setDrawnTo(false, sync);
      frame.resize(size.width, size.height, globalThis.devicePixelRatio);
    };
    // 2D until the frame says otherwise (a Canvas 2D frame never reports a 3D view).
    host.dataset['view3d'] = '2d';
    host.dataset['viewP'] = '0';
    const writeAxis = (a: FrameSummary['valueAxis']): void => {
      const v = valueAxisAttr({ valueAxis: a });
      if (v === undefined) host.removeAttribute('data-value-axis');
      else if (host.getAttribute('data-value-axis') !== v) host.setAttribute('data-value-axis', v);
    };
    /** Dev builds: the motion frames of the glide on screen (`data-glide-frames`). */
    let glideFrames = 0;
    const offs = [
      frame.on('view3d', (v) => {
        host.dataset['view3d'] = v.view;
        // The look: the waterfall's camera is fixed, so no grab cursor (owner decision 2026-11-30).
        if (v.style === undefined) delete host.dataset['view3dStyle'];
        else host.dataset['view3dStyle'] = v.style;
        host.dataset['viewP'] = String(Math.round(v.p * 1000) / 1000);
        setView3d(v);
        latest.current.onView3d?.(v);
      }),
      frame.on('a11y', (s) => {
        // The drawn window (e2e: the range morph's intermediate frames).
        host.dataset['view'] = `${String(s.fromMs)}:${String(s.toMs)}`;
        // Written here too: a glide's frames wrote it outside React, which keeps its own last value.
        writeAxis(s.valueAxis);
        lastSummary.current = s;
        setSummary(s);
        latest.current.onSummary?.(s);
      }),
      frame.on('hover', (h) => {
        // In 3D the hovered lane's row is the selected one (owner decision 2026-11-30), in the
        // tooltip's sort (T27-016).
        const lane = h !== null && 'lane' in h ? h.lane : undefined;
        const sort = tooltipOf(latest.current.spec).sort;
        const at =
          lane === undefined || h === null || !('rows' in h)
            ? 0
            : Math.max(
                0,
                sortedRows(h.rows, sort).findIndex((r) => r.key === lane),
              );
        setHoverState({ hover: h, selected: at });
        // The legend gets the rows by their display names (#204), as the card shows them.
        latest.current.onHover?.(namedHover(h, latest.current.names));
      }),
      frame.on('mark', (m) => {
        setMark(m);
      }),
      frame.on('wheelHint', () => {
        showWheelHint();
      }),
      frame.on('viewFixedHint', () => {
        showFixedViewHint();
      }),
      frame.on('pick', (e) => {
        latest.current.onPick?.(e, listRef.current);
      }),
      frame.on('brush', (b) => {
        const d = latest.current.dispatch;
        if (b.gesture === 'zoomOut') {
          d({ type: 'zoom', dir: 'out' });
          return;
        }
        d({ type: 'chartWindow', fromMs: b.fromMs, toMs: b.toMs });
      }),
      frame.on('commit', (c) => {
        const l = latest.current;
        // A time move is one push, as the brush (T03-016); every chart on the page follows it.
        // The reducer clamps a move past now (clampToNow); the frame morphs to the clamped window.
        if (c.window !== null) {
          l.dispatch({ type: 'chartWindow', fromMs: c.window.fromMs, toMs: c.window.toMs });
        }
        // A time-only commit (`value === null`) leaves the pin as it is.
        if (c.value !== null) setPin(c.value === 'auto' ? null : { key: l.pinKey, range: c.value });
      }),
      frame.on('select', (e) => {
        if (e.source === 'pointer' && claimed.current) return;
        // T25-005: a click on a mark inspects it; an empty click clears the selection.
        const l = latest.current;
        // A histogram's bins and brush go to its panel, which reads the bin's series (T21-015).
        if (l.spec.kind === 'histogram' || e.item?.kind === 'bin' || e.item?.kind === 'xRange') {
          l.onBinSelect?.(e, listRef.current);
          return;
        }
        if (e.item === null) {
          l.onEmptyClick?.();
          return;
        }
        // A geomap mark returns focus to the map's surface (T24-092).
        const back = e.item.kind === 'geo' ? hostRef.current : sliderRef.current;
        if (e.item.kind === 'segment') members.remember(e.item);
        const bars = barsDrawn(l.frameData, lastSummary.current);
        l.onInspect?.(
          targetOf(l.spec, l.frameData, e.item, l.names, panelId, bars),
          e.source,
          back,
        );
      }),
      frame.on('drawn', (d) => {
        // A refresh follow's motion frame (ADR-0054): its window and value axis, written outside
        // React (the summary is held until the motion ends; e2e reads these per frame).
        const g = d.glide;
        if (g !== undefined) {
          host.dataset['view'] = `${String(g.fromMs)}:${String(g.toMs)}`;
          writeAxis(g.valueAxis);
        }
        // Dev builds: how many frames the glide drew, counted from its first (a readout for a
        // machine without the e2e suite).
        if (import.meta.env.DEV) {
          if (g === undefined) glideFrames = 0;
          else host.dataset['glideFrames'] = String(++glideFrames);
        }
        // A draw at a superseded size leaves the progress up.
        if (d.cssWidth !== size.width || d.cssHeight !== size.height) return;
        // In the engine's frame callback: hides `pending` before this frame's paint.
        setDrawnTo(true, true);
      }),
    ];
    const l = latest.current;
    frame.setSpec(l.engineSpec);
    specRef.current = l.engineSpec;
    frame.setData(l.frameData);
    shownRef.current = l.frameData;
    followRef.current = false;
    pendingRef.current = null;
    sentRef.current = { from: l.from, to: l.to, fromMs: l.fromMs, toMs: l.toMs };
    frame.setTimeWindow({ fromMs: l.fromMs, toMs: l.toMs });
    frame.setTheme(l.theme);
    frame.setEvents(l.events);
    frame.setSelection(selectionRef.current);
    frame.setEmphasis?.(emphasisRef.current);
    frame.setOneDot?.(tooltipOf(l.spec).mode === 'single');
    l.onFrame?.(frame);
    // A new canvas is blank.
    setDrawnTo(false, false);
    // A new fill frame takes the host's last size at once, so it draws in its first frame.
    if (fill && memo.current !== null) {
      size = memo.current;
      resize(false);
    }

    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r === undefined) return;
      if (r.width > 0 && r.height > 0) memo.current = { width: r.width, height: r.height };
      // Re-applying an equal size would clear the canvas drawn in this frame.
      // So would a sub-pixel change that leaves the backing store's size unchanged.
      const dpr = globalThis.devicePixelRatio;
      const same = (a: number, b: number): boolean => Math.round(a * dpr) === Math.round(b * dpr);
      if (applied && same(r.width, size.width) && same(r.height, size.height)) return;
      size = { width: r.width, height: r.height };
      resize(true);
    });
    ro.observe(host);
    // A DPR change (zoom, another screen) does not resize the host: watch the resolution query.
    let mql: MediaQueryList | null = null;
    const onDpr = (): void => {
      resize(true);
      watchDpr();
    };
    const watchDpr = (): void => {
      mql?.removeEventListener('change', onDpr);
      try {
        mql = globalThis.matchMedia(`(resolution: ${String(globalThis.devicePixelRatio)}dppx)`);
        mql.addEventListener('change', onDpr);
      } catch {
        mql = null; // No matchMedia: DPR changes are picked up on the next resize.
      }
    };
    watchDpr();

    return () => {
      latest.current.onFrame?.(null);
      latest.current.onHover?.(null);
      for (const off of offs) off();
      ro.disconnect();
      mql?.removeEventListener('change', onDpr);
      // The workspace's frame is torn down in idle time once its modal is gone (owner decision
      // 2026-12-01), so the close's motion never waits on the engine.
      if (view3dMode === 'workspace') {
        frame.freeze?.();
        noteClose3d('hidden');
        whenIdle(() => {
          frame.dispose();
          noteClose3d('teardown');
        });
      } else frame.dispose();
      canvas.remove();
      delete host.dataset['frameId'];
      delete host.dataset['view'];
      delete host.dataset['view3d'];
      delete host.dataset['view3dStyle'];
      delete host.dataset['viewP'];
      setView3d(NO_3D);
      frameRef.current = null;
      canvasRef.current = null;
      setDrawnTo(false, false);
    };
  }, [
    engine,
    tz,
    noCrosshair,
    isBar,
    isHist,
    isStat,
    isGeo,
    fill,
    memo,
    showWheelHint,
    showFixedViewHint,
    panelId,
    members,
    view3dMode,
  ]);

  /** Gives the frame the latest spec, once. */
  const showSpec = useCallback(() => {
    const frame = frameRef.current;
    const next = latest.current.engineSpec;
    if (frame === null || specRef.current === next) return;
    specRef.current = next;
    frame.setSpec(next);
  }, []);
  useEffect(() => {
    // A kind change on a kept frame clears its canvas (the engine), so it is not drawn.
    if (kindRef.current !== engineSpec.kind) {
      drawnRef.current = false;
      setDrawn(false);
    }
    kindRef.current = engineSpec.kind;
    // What it says of single series goes with their data (`showData`), or below once none is held back.
    if (specRef.current === null || !sameButSeries(specRef.current, engineSpec)) showSpec();
  }, [engineSpec, showSpec]);
  /** Stops the pending refresh's hold timer. */
  const clearHold = useCallback(() => {
    if (holdRef.current !== null) window.clearTimeout(holdRef.current);
    holdRef.current = null;
    if (settleRef.current !== null) window.clearTimeout(settleRef.current);
    settleRef.current = null;
  }, []);
  /**
   * Gives the frame the latest data, with the pending refresh's window first (ADR-0055): a
   * follow's glides now, with its answer.
   */
  const showData = useCallback(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const l = latest.current;
    const p = pendingRef.current;
    pendingRef.current = null;
    clearHold();
    if (p !== null) {
      if (p.motion !== null) frame.setTimeWindow(p.window, p.motion);
      noteCut(
        hostRef.current,
        p.motion !== 'follow'
          ? 'reduced-motion'
          : l.frameData === shownRef.current
            ? 'no-answer'
            : null,
      );
    }
    followRef.current = false;
    shownRef.current = l.frameData;
    showSpec();
    frame.setData(l.frameData);
    setHeld({ fromMs: l.fromMs, toMs: l.toMs, epoch: l.refreshEpoch, stale: l.stale });
  }, [clearHold, showSpec]);
  /**
   * The pending refresh waits for its answer (ADR-0055): while it loads, up to
   * `REFRESH_LOAD_HOLD_MS`; with nothing loading, `FOLLOW_HOLD_MS`. Then its window goes alone:
   * the chart glides (or cuts) over the data on screen, and the store's stale spans show.
   */
  const armHold = useCallback(() => {
    if (holdRef.current !== null) return;
    const check = (): void => {
      holdRef.current = null;
      const p = pendingRef.current;
      const frame = frameRef.current;
      if (p === null || frame === null) return;
      const l = latest.current;
      const left = p.since + REFRESH_LOAD_HOLD_MS - performance.now();
      if (l.fetching && left > 0) {
        holdRef.current = window.setTimeout(check, Math.min(FOLLOW_HOLD_MS, left));
        return;
      }
      pendingRef.current = null;
      followRef.current = false;
      gateRef.current?.leave(gateKey);
      if (p.motion !== null) frame.setTimeWindow(p.window, p.motion);
      // The data on screen again: a follow glides over it now (the controller holds no longer).
      if (shownRef.current !== null) frame.setData(shownRef.current);
      noteCut(hostRef.current, 'hold-expired');
      setHeld({ fromMs: l.fromMs, toMs: l.toMs, epoch: l.refreshEpoch, stale: l.stale });
    };
    holdRef.current = window.setTimeout(check, FOLLOW_HOLD_MS);
  }, [gateKey]);
  /**
   * The latest render's window and refresh epoch, decided once (both effects below call it first,
   * so whichever runs first in a commit takes them): `sendWindow`, or a refresh of a fixed range (the
   * epoch moved, the window did not), held as a follow to the same window (under reduced motion,
   * no window) until its answer (ADR-0055).
   */
  const takeWindow = useCallback((): TimeMotion | 'refresh' | 'inPlace' | null => {
    const l = latest.current;
    const frame = frameRef.current;
    const w = { from: l.from, to: l.to, fromMs: l.fromMs, toMs: l.toMs };
    const m = sendWindow(frame, sentRef, w, pendingRef);
    const refreshed = epochRef.current !== l.refreshEpoch;
    epochRef.current = l.refreshEpoch;
    if (m !== null || !refreshed || frame === null) return m;
    pendingRef.current = {
      window: { fromMs: l.fromMs, toMs: l.toMs },
      motion: reducedMotion() ? null : 'follow',
      since: pendingRef.current?.since ?? performance.now(),
    };
    return 'inPlace';
  }, []);
  useEffect(() => {
    // A window changed in the same commit goes first: a refresh's follow glides with its data.
    const m = takeWindow();
    const refresh = m === 'refresh' || m === 'inPlace';
    if (m !== null) followRef.current = refresh;
    if (refresh) armHold();
    const frame = frameRef.current;
    if (frame === null) return;
    // A refresh waits for its answer: the window and the data shown while it loads are held back.
    if (followRef.current && fetching) {
      gate?.hold(gateKey);
      return;
    }
    // A fixed range's refresh with no load yet (its refetch starts after this commit): the data of
    // this render is not its answer; it waits for the load, or for the hold.
    if (m === 'inPlace' && !fetching) return;
    if (frameData === shownRef.current) {
      if (!followRef.current) return;
      // The load ended with the data already shown (a failure, the same answer): the follow glides
      // over it, once the load has not started again at once (Refresh now cancels a refetch and
      // runs it again, ADR-0055).
      if (settleRef.current !== null) window.clearTimeout(settleRef.current);
      settleRef.current = window.setTimeout(() => {
        settleRef.current = null;
        const l = latest.current;
        if (!followRef.current || l.fetching || l.frameData !== shownRef.current) return;
        if (gateRef.current !== null) gateRef.current.ready(gateKey, showData);
        else showData();
      }, NO_ANSWER_SETTLE_MS);
      return;
    }
    // A follow's answer waits for the board's other answers: the charts glide together.
    if (followRef.current && gate !== null) gate.ready(gateKey, showData);
    else showData();
  }, [frameData, fetching, gate, gateKey, showData, armHold, takeWindow]);
  // An unmounted chart takes no part in the board's follow, and its hold timer stops.
  useEffect(
    () => () => {
      gate?.leave(gateKey);
      clearHold();
    },
    [gate, gateKey, clearHold],
  );
  useEffect(() => {
    // The range morph (or a refresh's follow): the camera glides; under reduced motion it cuts.
    const m = takeWindow();
    if (m === null) return;
    followRef.current = m === 'refresh' || m === 'inPlace';
    if (followRef.current) {
      armHold();
      return;
    }
    clearHold();
    // Another window change ends a follow's wait for the board: its data goes with it.
    if (gate?.waiting(gateKey) === true) {
      gate.leave(gateKey);
      showData();
    }
  }, [
    from,
    to,
    fromMs,
    toMs,
    refreshEpoch,
    gate,
    gateKey,
    showData,
    armHold,
    clearHold,
    takeWindow,
  ]);
  useEffect(() => {
    // After the data's effect, which holds a follow's answer back: with it only where it has other series than are
    // shown. With the same ones, as when a person picks a colour, the spec goes at once.
    const shown = shownRef.current;
    const others =
      frameData.kind === 'series' &&
      shown?.kind === 'series' &&
      !sameKeys(frameData.series, shown.series);
    if (!followRef.current || !others) showSpec();
  }, [engineSpec, frameData, showSpec]);
  useEffect(() => {
    frameRef.current?.setTheme(theme);
  }, [theme]);
  useEffect(() => {
    frameRef.current?.setEvents(events);
  }, [events]);
  useEffect(() => {
    selectionRef.current = selection;
    frameRef.current?.setSelection(selection);
  }, [selection]);
  const isSingle = tip.mode === 'single';
  // About one line, or the one range: few enough rows to go with the pointer.
  const isSmall = isSingle || tip.of !== undefined;
  useEffect(() => {
    frameRef.current?.setOneDot?.(isSingle);
  }, [isSingle]);
  useEffect(() => {
    emphasisRef.current = askedEmphasis;
    frameRef.current?.setEmphasis?.(askedEmphasis);
  }, [askedEmphasis]);
  useEffect(() => {
    onEmphasisRef.current?.(ownEmphasis);
  }, [ownEmphasis]);
  useEffect(
    () => () => {
      onEmphasisRef.current?.(null);
    },
    [],
  );

  // The summary label follows the spec (title, unit, kind) and the zone as well as the summary: the
  // engine emits `a11y` only when the numbers change.
  useEffect(() => {
    if (isGeo) return;
    const label = summary === null ? spec.title : summaryLabel(spec, summary, tz);
    // In 3D the lanes' names too (owner decision 2026-11-30).
    const lanesLabel = in3d && spec.kind === 'line' ? lanesText(frameData, lanes) : '';
    canvasRef.current?.setAttribute(
      'aria-label',
      lanesLabel === '' ? label : `${label} ${lanesLabel}`,
    );
    // A bar chart's bars, by name and value, for assistive technology (T22-013 subset, VIZ-068).
    if (isBar || isHist) canvasRef.current?.setAttribute('aria-describedby', barListId);
    else canvasRef.current?.removeAttribute('aria-describedby');
  }, [spec, summary, tz, engine, isStat, isBar, isHist, isGeo, barListId, in3d, frameData, lanes]);

  // The readout card outside the panel, never over the plot (CSSOM, T18-004).
  // In 3D (owner decision 2026-11-30) beside the pointer inside the modal instead.
  // A tooltip with no card (`hidden`, or `single` without its row; T27-016) has no anchor.
  const lanes3d = in3d && spec.kind === 'line';
  const card = hasCard(hover, tip.mode, tip.sort, selected, lanes3d);
  // The alert lanes lie between the plot and the time axis: the hovered time and the card go below them.
  // Under cells as many px as were left there; none until they are drawn with the alerts.
  const lanesH = at2d ? (summary?.alertBand ?? laneBandOf(spec, 0)) : 0;
  const note = said !== null && popup === null && at2d && (said.pointed || !card) ? said : null;
  useReadout(
    tooltipRef,
    hostRef,
    isGeo ? null : card ? hover : note,
    summary?.plot ?? null,
    [hover, summary, selected, isGeo, in3d, card, note, isSmall],
    // The card follows the pointer itself, and leaves the time under the plot readable.
    {
      near: in3d ? 'host' : isSmall && 'window',
      track: !isGeo,
      foot: noCrosshair ? 0 : BOTTOM + lanesH,
    },
  );

  // The hovered time's pill on the time axis under the crosshair, kept inside the plot's width.
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (pill === null || hover === null || summary === null) return;
    const p = summary.plot;
    const half = pill.offsetWidth / 2;
    const x = Math.min(Math.max(hover.xCss, p.x + half), p.x + Math.max(half, p.width - half));
    glideTo(pill, x - half, p.y + p.height + lanesH + space['0-5'], FOLLOW_TAU_MS);
  }, [hover, summary, lanesH]);

  // The geomap's tooltip beside the hovered mark, flipped at the edges (CSSOM, T18-004).
  useLayoutEffect(() => {
    const tip = geoTipRef.current;
    const host = hostRef.current;
    if (tip === null || host === null || hover === null || !isGeo) return;
    const left = tooltipLeft(hover.xCss, tip.offsetWidth, host.clientWidth);
    const below = hover.yCss + GEO_TIP_GAP;
    const top =
      host.clientHeight > 0 && below + tip.offsetHeight > host.clientHeight
        ? Math.max(0, hover.yCss - GEO_TIP_GAP - tip.offsetHeight)
        : below;
    tip.style.translate = `${px(left)} ${px(top)}`;
  }, [hover, isGeo]);

  // The bar chart's card outside the panel, level with the marked bar (CSSOM, T18-004).
  useReadout(markRef, hostRef, mark, summary?.plot ?? null, [mark, summary]);

  // The crosshair slider covers the plot; pointer input passes through to the canvas.
  useLayoutEffect(() => {
    const s = sliderRef.current;
    if (s === null || summary === null) return;
    const p = summary.plot;
    s.style.left = px(p.x);
    s.style.top = px(p.y);
    s.style.width = px(Math.max(0, p.width));
    s.style.height = px(Math.max(0, p.height));
  }, [summary]);

  // The corner's 3D key and notices keep clear of the right axis's labels (#565): over the plot, and under
  // the axis's title, which ends there (#883).
  const sides = useMemo(() => stackSides(spec), [spec]);
  const stacked = useMemo(() => stackedRows(spec), [spec]);
  const shapes = useMemo(
    () => swatchShapes(spec, data.kind === 'series' ? data.series.map((s) => s.key) : []),
    [spec, data],
  );
  const rightAxis = sides !== null && at2d;
  const rightTitle =
    rightAxis &&
    spec.kind === 'line' &&
    (spec.axes ?? []).some(
      (a) => a.side === 'right' && a.placement !== 'hidden' && (a.label ?? '') !== '',
    );
  useLayoutEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (host === null || canvas === null || summary === null || !rightAxis) return undefined;
    const { x, y, width } = summary.plot;
    host.style.setProperty('--right-axis', px(Math.max(0, canvas.offsetWidth - x - width)));
    if (rightTitle) host.style.setProperty('--right-title', px(y));
    return () => {
      host.style.removeProperty('--right-axis');
      host.style.removeProperty('--right-title');
    };
  }, [summary, rightAxis, rightTitle]);

  // The Reset Y axis button over the plot's top-left corner (CSSOM, T08-023).
  useLayoutEffect(() => {
    const b = resetRef.current;
    if (b === null || summary === null) return;
    b.style.translate = `${px(summary.plot.x + space['1'])} ${px(summary.plot.y + space['1'])}`;
  }, [summary, valueRange]);

  const onSliderKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    // Escape clears an active crosshair (the engine does that) and goes no further, so a dialog
    // around the chart closes only on the next Escape. The engine prevents the key when it had a crosshair,
    // which it shows a frame later: right after End there is none here yet.
    if (e.key === 'Escape') {
      if (hover !== null || e.defaultPrevented) e.stopPropagation();
      return;
    }
    // The engine moves and selects a state timeline's marks (T21-005, T21-009).
    if (isState) return;
    if ((e.key === 'Enter' || e.key === ' ') && onInspect !== undefined) {
      // T25-005: the keyboard crosshair's selected row is inspected.
      const row =
        hover?.source === 'keyboard' ? sortedRows(hover.rows, tip.sort)[selected] : undefined;
      if (hover === null || hover.tMs === null || row === undefined) return;
      e.preventDefault();
      const item = hoverItemOf(spec, frameData, { ...hover, tMs: hover.tMs }, row, toMs);
      onInspect(
        targetOf(spec, frameData, item, names, '', barsDrawn(frameData, summary)),
        'keyboard',
        e.currentTarget,
      );
      return;
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const n = hover?.rows.length ?? 0;
    const step = e.key === 'ArrowUp' ? -1 : 1;
    setHoverState((s) => ({
      ...s,
      selected: Math.min(Math.max(0, n - 1), Math.max(0, s.selected + step)),
    }));
  };

  /** `T` and Esc (T27-012, plan §3.6): the 3D view; never while typing in a field. */
  /** `T` and Esc of the 3D view (#69 Part 1); true when the key was the view's. */
  const onFrameKey = (e: KeyboardEvent<HTMLDivElement>): boolean => {
    if (!has3d || e.altKey || e.ctrlKey || e.metaKey) return false;
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]') !== null) return false;
    const frame = frameRef.current;
    if (frame === null) return false;
    if ((e.key === 't' || e.key === 'T') && !e.shiftKey) {
      if (!view3d.available) return false;
      // The workspace opens from the panel; in the workspace Esc and Close end the 3D view.
      if (view3dMode === 'workspace') return false;
      e.preventDefault();
      if (view3dMode === 'modal') {
        onOpen3d?.(hostRef.current);
        return true;
      }
      frame.setView(view3d.view === '3d' ? '2d' : '3d', 'morph');
      return true;
    }
    if (view3dMode === 'workspace') return false;
    if (e.key === 'Escape' && view3d.view === '3d') {
      e.preventDefault();
      e.stopPropagation();
      frame.setView('2d', 'morph');
      return true;
    }
    return false;
  };
  const compare = comparisonNotice(view3d, frameData);

  const plot = summary?.plot ?? null;
  // T30-007: the colour bar in the room right of the plot (a narrow plot's chip takes none); under
  // forced colours (T30-006) the band list instead.
  const bandSpec =
    engineSpec.kind === 'line' && engineSpec.bandPatterns === true && view3d.p <= 0 && plot !== null
      ? engineSpec
      : null;
  const bandList = bandSpec !== null;
  const bars =
    plot === null
      ? []
      : colourBars.map((b) => ({
          ...b,
          model: barModel(b.scale, plot.height, unitLabel(b.scale.unit)),
        }));
  const room =
    bandList || (bars.length > 0 && plot !== null && plot.width >= BAR_MIN_PLOT)
      ? bandList
        ? styles['colourRoomWide']
        : styles['colourRoom']
      : undefined;
  const hoverValue =
    hover !== null && hover.tMs !== null && hover.rows.length > 0
      ? (sortedRows(hover.rows, tip.sort)[selected]?.value ??
        sortedRows(hover.rows, tip.sort)[0]?.value ??
        null)
      : null;
  const drawnBars = barsDrawn(frameData, summary);
  const span = hoverSpan(spec, hover, drawnBars);
  const geoItem =
    isGeo && hover !== null && 'item' in hover && hover.item.kind === 'geo' ? hover.item : null;
  const geoLines =
    geoItem === null || frameData.kind !== 'geo'
      ? []
      : geoTooltip(frameData.geo, geoItem, spec.unit);
  useValueGrab(
    geoLines.length === 0
      ? null
      : () => ({ title: spec.title, tMs: null, timeZone: tz, rows: [], lines: geoLines }),
  );
  const markRow =
    mark === null || frameData.kind !== 'categories'
      ? undefined
      : frameData.categories.find((r) => r.key === mark.key);
  return (
    <div
      ref={hostRef}
      data-zoom-point=""
      onPointerDownCapture={(e) => {
        claimed.current = false;
        const plain = e.button === 0 && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
        const at = e.target as Element;
        // Not a control over the chart, nor one that its overlay opened elsewhere.
        const own = e.currentTarget.contains(at) && at.closest('button, a') === null;
        if (own) setPopup(null);
        press.current =
          plain && own ? { id: e.pointerId, x: e.clientX, y: e.clientY, far: 0 } : null;
      }}
      onPointerMoveCapture={(e) => {
        const p = press.current;
        if (p?.id === e.pointerId) {
          p.far = Math.max(p.far, Math.hypot(e.clientX - p.x, e.clientY - p.y));
        }
      }}
      onPointerUpCapture={(e) => {
        const p = press.current;
        press.current = null;
        if (p?.id !== e.pointerId) return;
        const touch = e.pointerType === 'touch';
        const far = Math.max(p.far, Math.hypot(e.clientX - p.x, e.clientY - p.y));
        if (far >= (touch ? TAP_PX : PRESS_PX)) return;
        const r = e.currentTarget.getBoundingClientRect();
        claimed.current = claim.current?.(e.clientX - r.left, e.clientY - r.top, touch) === true;
      }}
      className={cx(
        styles['frame'],
        fill ? styles['fill'] : isStat ? styles['stat'] : styles['chart'],
        isBar ? styles['barFrame'] : undefined,
        room,
      )}
      data-chart-frame=""
      data-frame-ready={summary === null ? 'false' : 'true'}
      // Drawn at the current size with every label (#69 Part 1: a label may wait for a lazy face).
      data-frame-drawn={drawn ? 'true' : 'false'}
      data-selection-keys={selection === null ? '' : selection.keys.join(',')}
      // #535: the series the line is asked to emphasise (its own hover's, else the legend's).
      data-emphasis={(ownEmphasis ?? askedEmphasis) || undefined}
      data-plot={plot === null ? undefined : [plot.x, plot.y, plot.width, plot.height].join(',')}
      data-value-axis={valueAxisAttr(summary)}
      data-has-3d={has3d ? '' : undefined}
      // The host's action row has the 3D button (`view3dSlot`): no key in the corner.
      data-view3d-slotted={has3d && slotted ? '' : undefined}
      data-compare={compare?.lanes}
      {...(isGeo
        ? {
            // The map's plot surface: the engine's camera keys land here (T24-091).
            tabIndex: 0,
            role: 'application',
            'aria-roledescription': t('geo.surface.role'),
            'aria-label': spec.title,
            'data-surface': 'geo',
          }
        : {})}
    >
      {!noCrosshair && (
        <div
          ref={sliderRef}
          role="slider"
          tabIndex={0}
          className={cx(styles['crosshair'])}
          aria-label={t('chart.crosshair', { title: spec.title })}
          aria-valuemin={summary?.fromMs ?? fromMs}
          aria-valuemax={summary?.toMs ?? toMs}
          aria-valuenow={hover?.tMs ?? summary?.toMs ?? toMs}
          aria-valuetext={crosshairText(spec, hover, tz, selected, drawnBars)}
          onKeyDown={(e) => {
            // The engine's controller may already have prevented the key (End, Escape): the
            // slider's own handling still runs unless the key was the 3D view's.
            if (!onFrameKey(e)) onSliderKey(e);
          }}
        />
      )}
      {spec.kind === 'stat' && frameData.kind === 'stats' && (
        <StatTiles
          spec={spec}
          tiles={frameData.tiles}
          coverage={frameData.coverage}
          size={plot}
          hostRef={hostRef}
          selected={selectedKeys}
          window={{ fromMs, toMs }}
          single={{
            label: t('inspector.inspect', { title: spec.title }),
            target: () => statTarget(spec, frameData, names),
          }}
          {...(onInspect === undefined ? {} : { onInspect })}
        />
      )}
      {(spec.kind === 'gauge' || spec.kind === 'bullet') && frameData.kind === 'stats' && (
        <StatTiles
          spec={spec}
          tiles={frameData.tiles}
          coverage={frameData.coverage}
          size={plot}
          hostRef={hostRef}
          selected={selectedKeys}
          window={{ fromMs, toMs }}
          {...(onInspect === undefined ? {} : { onInspect })}
          {...(onBrushKeys === undefined ? {} : { onBrush: onBrushKeys })}
          {...(onEmptyClick === undefined ? {} : { onClear: onEmptyClick })}
        />
      )}
      {spec.kind === 'gauge' &&
        plot !== null &&
        frameData.kind === 'stats' &&
        frameData.tiles.length > 0 &&
        arcHidden(gaugeTileRects(spec, frameData.tiles.length, plot.width, plot.height), spec) && (
          <p className={cx(styles['notice'], styles['arcNote'])} role="status" data-arc-hidden="">
            {t('gauge.arcHidden')}
          </p>
        )}
      {spec.kind === 'stat' && frameData.kind !== 'stats' && onInspect !== undefined && (
        <button
          type="button"
          className={cx(styles['inspect'])}
          aria-label={t('inspector.inspect', { title: spec.title })}
          onClick={(e) => {
            onInspect(
              statTarget(spec, frameData, names),
              e.detail === 0 ? 'keyboard' : 'pointer',
              e.currentTarget,
            );
          }}
        />
      )}
      {isBar && frameData.kind === 'categories' && (
        <BarList
          ref={listRef}
          id={barListId}
          spec={spec}
          data={frameData}
          active={mark?.source === 'keyboard' ? mark.index : null}
          selected={selectedKeys}
        />
      )}
      {spec.kind === 'histogram' && frameData.kind === 'histogram' && (
        <BinList
          ref={listRef}
          id={barListId}
          spec={spec}
          frame={frameData.histogram}
          active={
            hover?.source === 'keyboard' && 'item' in hover && hover.item.kind === 'bin'
              ? hover.item.index
              : null
          }
        />
      )}
      {isBar && (
        <MarkTooltip
          ref={markRef}
          mark={mark}
          row={markRow}
          unit={spec.unit}
          ghost={spec.kind === 'barchart' && spec.ghost}
          {...(markRow === undefined
            ? {}
            : {
                format: formatOf(spec.fieldFormat, markRow.key, spec.unit),
                unjudged: spec.kind === 'bargauge' ? unjudgedText(spec, markRow.key) : null,
              })}
          {...(markLines === undefined || markRow === undefined
            ? {}
            : { lines: markLines(markRow) })}
        />
      )}
      {!noCrosshair &&
        view3d.p <= 0 &&
        hover !== null &&
        hover.tMs !== null &&
        summary !== null && (
          <div
            ref={pillRef}
            className={cx(styles['timePill'])}
            data-hover-time=""
            aria-hidden="true"
          >
            {span === null ? formatTime(hover.tMs, tz) : spanText(span, tz)}
          </div>
        )}
      {!noCrosshair && (
        <ChartTooltip
          ref={tooltipRef}
          title={spec.title}
          note={note}
          hover={hover}
          plot={plot}
          selected={selected}
          unit={valueUnit(spec)}
          formats={spec.kind === 'line' ? (spec.fieldFormat ?? null) : null}
          timeZone={tz}
          span={span}
          stacked={stacked}
          sides={sides}
          scale={colourScale}
          shapes={shapes}
          lanes3d={lanes3d}
          emphasis={ownEmphasis}
          mode={tip.mode}
          sort={tip.sort}
          pairs={tip.pairs}
          of={tip.of}
          data={frameData}
          lines={spec.kind === 'line'}
          plain={plainTooltip}
        />
      )}
      {plot !== null &&
        bars.map((b) => (
          <ColourBar
            key={b.scale.source}
            scale={b.scale}
            model={b.model}
            plot={plot}
            value={b.scale === colourScale ? hoverValue : null}
            weight={b.weight}
          />
        ))}
      {bandSpec !== null && plot !== null && (
        <BandList
          lines={bandSpec.thresholds ?? []}
          direction={bandSpec.thresholdDirection ?? 'above'}
          plot={plot}
        />
      )}
      {isGeo && (
        <div
          ref={geoTipRef}
          className={cx(styles['tooltip'])}
          data-chart-tooltip=""
          aria-hidden="true"
          hidden={geoLines.length === 0}
        >
          {geoLines.map((line, i) => (
            <div key={`${String(i)}:${line}`} className={cx(styles['row'])} data-tooltip-line="">
              {line}
            </div>
          ))}
        </div>
      )}
      {overlay !== undefined &&
        summary !== null &&
        at2d &&
        (marksTime(spec.kind) || spec.kind === 'barchart') &&
        overlay(summary, claim)}
      {popup}
      {spec.kind === 'line' &&
        staleBoxes(summary, shownStale).map((b) => (
          <StaleSpan key={`${String(b.x)}:${String(b.width)}`} box={b} />
        ))}
      {!isStat &&
        !isGeo &&
        (summary?.thresholdLabels ?? [])
          .filter((b) => b.clipped)
          .map((b) => (
            <ThresholdHit key={`${String(b.box.x)},${String(b.box.y)}`} box={b.box} text={b.text} />
          ))}
      {!isStat &&
        !isGeo &&
        (summary?.eventLabels ?? []).map((b) => (
          <EventHit
            key={b.ids.join(',')}
            box={b.box}
            x={b.x}
            text={eventText(b.ids, eventsById, tz)}
            host={hostRef}
          />
        ))}
      {valueRange !== null && (
        // The kit Button takes no ref, so its wrapper is the placed element.
        <div ref={resetRef} className={cx(styles['resetValue'])}>
          <Button
            variant="secondary"
            aria-label={t('chart.valueAxis.resetLabel', { title: spec.title })}
            onPress={() => {
              setPin(null);
              sliderRef.current?.focus();
            }}
          >
            {t('chart.valueAxis.reset')}
          </Button>
        </div>
      )}
      {has3d && view3dMode !== 'workspace' && !slotted && (
        <View3DButton
          state={view3d}
          onToggle={() => {
            if (view3dMode === 'modal') {
              onOpen3d?.(hostRef.current);
              return;
            }
            frameRef.current?.setView(view3d.view === '3d' ? '2d' : '3d', 'morph');
          }}
        />
      )}
      {compare?.text !== undefined && (
        <p className={cx(styles['notice'], styles['compareNotice'])} role="status">
          {compare.text}
        </p>
      )}
      {!isBar &&
        !isGeo &&
        frameData.kind !== 'stats' &&
        summary !== null &&
        summary.seriesShown < summary.seriesTotal && (
          <p className={cx(styles['notice'])} role="status">
            {t('chart.truncated', { shown: summary.seriesShown, total: summary.seriesTotal })}
          </p>
        )}
      {noteHost === null && spec.kind === 'bars' && (
        <BarsNote
          store={ownNote}
          className={cx(styles['notice'], styles['barsNotice'])}
          left={summary?.plot.x ?? 0}
        />
      )}
      {spec.kind === 'line' && summary?.excluded !== undefined && (
        // T27-006 (#408): what the axes do not show, "N ≤ 0 not shown", "K values outside …".
        <p className={cx(styles['notice'])} role="status" data-axis-note="">
          {axisNoteText(summary.excluded)}
        </p>
      )}
      {issue !== null && (
        <p className={cx(styles['notice'])}>{t('chart.invalid', { reason: issueText(issue) })}</p>
      )}
      {unsupported && <p className={cx(styles['notice'])}>{t('chart.unsupported')}</p>}
      {!isStat && !isGeo && !isBar && !isPie && !isHist && wheelHint.hint}
      {spec.kind === 'line' && fixedViewHint.hint}
      {(before === null ? pending !== undefined : before.node !== null) &&
        !drawn &&
        !unsupported && (
          <div className={cx(styles['pending'])} data-chart-pending="">
            {before === null ? pending : before.node}
          </div>
        )}
    </div>
  );
}
