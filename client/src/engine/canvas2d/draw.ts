/**
 * The Canvas 2D marks (plan #58 §4.1): axes, line, stacked bars, heatmap, stat and the overlay.
 * Every colour comes from `ThemeColours` (generated tokens); every number goes through
 * `formatValue` or `formatCompact` (T08-027). The layer functions return what picking, the overlay
 * and the camera (#93) need: the value-label band width, the value domain and whether the band
 * was held.
 *
 * Event markers (ADR-0023, #64 Part C §4.2): on line, bars and heatmap, a label band above the plot
 * once the frame has events, and a solid `text-muted` line per event in view over the series and
 * the thresholds, with labels in the band (`eventMark.ts`).
 *
 * Threshold lines (ADR-0022, #64 Part B §4.2): on line and bars, dashed lines in their state colour
 * (from `StateEncoding`, T02-004) after the series, with labels that are stacked, truncated or
 * gathered into an overflow chip but never dropped; the auto value domain includes them. A stat
 * draws its value top left and, with series data, a full-bleed sparkline of its first series under
 * the head with a shaded area (§4.3; #282 Part 2a §4.4), unless its graph mode is `none` (T22 §5.1).
 *
 * Value labels (T02-011 as amended by #93): the band is at least as wide as the widest compact
 * label of the unit (`minValueBand`). Under a held band (`LayerInput.band`), each tick label is
 * drawn in full when it fits, else in compact form, else whole inside the plot on a chip; the plot
 * rectangle then depends only on the held width.
 */
import { radius, size, space } from '../../styles/tokens';
import {
  EMPTY_COVERAGE,
  type FrameData,
  type HeatmapFrame,
  type SeriesFrame,
} from '../../data/frames';
import {
  compactSamples,
  formatCompact,
  tickTexts,
  formatValue,
  tickBase,
  type Unit,
} from '../../i18n/format';
import type {
  EventMarker,
  FrameSelection,
  FrameSummary,
  HoverEvent,
  StateHoverEvent,
  PlotRect,
  TimeWindow,
  ValueRange,
  VisSpec,
} from '../api';
import { drawBargauge, type GaugeInput } from './bargauge';
import { drawBarchart, type BarPick } from './barchart';
import { drawPie } from './pie';
import { drawStat } from './stat';
import { drawGaugeTiles } from './gauge';
import { drawEdgeSegments } from './edgeSegments';
import { drawAreas, type AreaPaint } from './area';
import {
  colourStrips,
  colouringOf,
  drawColouredFills,
  inBand,
  rampFillGradient,
  strokeColoured,
} from './colourBy';
import { bandPolygons, drawFills, schemeBands, strokeBanded } from './fill';
import { axisUnitOf, stackedOf, styleOf, type StackedFrame } from '../../vis/style';
import { drawOf, negatedExtent, replacesStroke, strokeOf } from '../../vis/drawStyle';
import { interpolationOf } from '../../vis/interpolation';
import { drawStyledSeries, type StyledParts } from './drawStyle';
import {
  drawAxisExtras,
  lineAxes,
  type LineAxes,
  type LineAxesInput,
  linesInScale,
  scaledFrame,
  seriesSide,
  usesAxes,
} from './axesLayout';
import { fillBar } from './barFill';
import { bucketScale, type BucketScale } from './bucketScale';
import {
  bucketEnd,
  columnCount,
  lineColumns,
  mergeBars,
  mergeBuckets,
  type Column,
} from './columns';
import type { Ctx2D } from './ctx';
import {
  AXIS_FONT,
  LABEL_HEIGHT,
  laneBandOf,
  layoutPlot,
  SPARK_MIN_H,
  STAT_FONT,
  STAT_HEAD,
} from './layout';
import { drawAlertUnder } from './alertUnder';
import { rampIndex, seriesColourIndex, withAlpha, type ThemeColours } from './palette';
import {
  barStats,
  extent,
  frameSummary,
  heatmapStats,
  lineStats,
  lowerBound,
  NONE,
  stackedTotals,
  type Stats,
} from './summary';
import { drawHistogram, type HistPick, type HistogramDraw } from './histogram';
import { drawEventLabels, drawEventLines, eventBandOf, layoutEventLabels } from './eventMark';
import type { PatternTiles } from './patternTiles';
import { drawStateOverlay, drawStateTimeline, type StatePick } from './stateTimeline';
import { drawFocusRing, drawSelectionBand, matchedKeys } from './selection';
import type { StatShown } from './statMotion';
import {
  drawThresholds,
  thresholdDirectionOf,
  thresholdsOf,
  withThresholds,
} from './thresholdMark';
import { timeTicks } from './timeTicks';
import { tickY, valueTicks } from './valueTicks';
import { MAX_SERIES } from './limits';

/** Canvas fonts (plan #58 Appendix A §A.3), defined in `layout.ts`. */
export { AXIS_FONT, STAT_FONT };
/** The threshold domain and label layout (ADR-0022), defined in `thresholdMark.ts`. */
export { layoutThresholdLabels, withThresholds } from './thresholdMark';

/** The most series a frame draws (ADR-0014 §4), defined in `limits.ts`. */
export { MAX_SERIES };

/** The smallest stat frame that draws a sparkline (ADR-0022), defined in `layout.ts`. */
export { SPARK_MIN_H };

/** The stat head (ADR-0022), defined in `layout.ts`. */
export { STAT_HEAD };

export interface LayerInput {
  readonly ctx: Ctx2D;
  readonly spec: VisSpec;
  readonly data: FrameData;
  readonly window: TimeWindow;
  /** The end of the window the frame is set to (`FrameController.setToMs`); absent = `window`'s. */
  readonly setToMs?: number;
  readonly cssW: number;
  readonly cssH: number;
  readonly timeZone: string;
  readonly colours: ThemeColours;
  /** Manual value range (line, bars); null = auto. */
  readonly valueRange: ValueRange | null;
  /** Held value-label band width (#93); null = measure. */
  readonly band: number | null;
  /**
   * The narrowest value-label band, CSS px. The interim renderer passes T02-011's minimum,
   * `minValueBand(ctx, unit)`; the engine-fixture generator passes 0, because the Rust layout
   * (`dash-axes`) draws no text until #69 and has no minimum yet.
   */
  readonly minBand: number;
  /** The frame's event markers (ADR-0023); absent or [] = none, and no label band. */
  readonly events?: readonly EventMarker[];
  /** The page selection (ADR-0025); absent or null = none. */
  readonly selection?: FrameSelection | null;
  /** Device px per CSS px, for the band's 1 device px minimum; absent = 1. */
  readonly dpr?: number;
  /**
   * The dim layer's scratch canvas (plan #68 C2c2 §1, ADR-0032): a line layer with a match draws
   * its unmatched series onto it at alpha 1 and composites it once at `dimmed`; without a match it
   * is released to 0×0. Absent: each unmatched series is stroked at `dimmed` (no frame).
   */
  readonly scratch?: DimScratch | null;
  /** The range morph's reveal (line, no selection); absent or null = none. */
  readonly reveal?: LineReveal | null;
  /**
   * A line's hovered series (#535), by key: drawn `HOVER_WIDTH_SCALE` times wider over the others,
   * which are composited once at `HOVER_DIMMED` (on the scratch, as a selection's); a selection
   * that dims wins, and the draw styles that replace the stroke and the points are not
   * emphasised (the engine's rule). Absent, null or not shown: none.
   */
  readonly emphasis?: string | null;
  /** Bars and bar chart: plain flat fills, no gradient or highlight (forced colours); absent = false. */
  readonly plain?: boolean;
  /**
   * Category patterns are on (the "Patterns on charts" preference, or forced colours / high
   * contrast; T21-003 as amended 2026-11-30): the state timeline ticks narrow alert runs that hold
   * no glyph; absent = false.
   */
  readonly patterns?: boolean;
  /**
   * The bar chart's motion at this frame (`barMotion.ts`): the grow progress ∈ [0, 1] and each
   * bar's hover alpha; absent = landed, no hover.
   */
  readonly barMotion?: { readonly grow: number; readonly alpha: (key: string) => number } | null;
  /** The state timeline's pattern tiles (T21-003); absent = no patterns. */
  readonly tiles?: PatternTiles | null;
  /** The board panel, for the state timeline's run ids (T21 §5); absent = ''. */
  readonly panelId?: string;
  /**
   * A stat's refresh motion at this frame (`statMotion.ts`): the number and the sparkline's value
   * range to draw instead of the data's own; absent or null = the data's.
   */
  readonly stat?: StatShown | null;
  /** A fill pattern by name in `pattern-ink` (a pie's wedges, T22-004); absent or null = none. */
  readonly pattern?: (name: string) => CanvasPattern | null;
  /** A bar gauge's rows scroll (ADR-0047): the frame's offset and its scroll calls; absent = 0. */
  readonly gauge?: GaugeInput | null;
  /** A histogram's pattern tiles and selection counts (ADR-0045); absent or null = none. */
  readonly histogram?: HistogramDraw | null;
}

/**
 * A line's reveal (the range morph): the new series are drawn left of `x` (CSS px; Infinity: all
 * of them), with a glowing head at `x` while `head`; `prev`, the series drawn before, under them
 * at `prevAlpha` (0: not drawn), with no area.
 */
export interface LineReveal {
  readonly x: number;
  readonly head: boolean;
  readonly prev: readonly SeriesFrame[];
  readonly prevAlpha: number;
}

/** The value of `s` at time `t`, linear between its neighbouring finite samples; NaN outside. */
export function valueAt(s: SeriesFrame, t: number): number {
  const k = lowerBound(s.timestamps, t);
  const t1 = s.timestamps[k];
  const v1 = s.values[k] ?? NaN;
  if (t1 === t) return v1;
  const t0 = s.timestamps[k - 1];
  const v0 = s.values[k - 1] ?? NaN;
  if (t0 === undefined || t1 === undefined || !Number.isFinite(v0) || !Number.isFinite(v1)) {
    return NaN;
  }
  return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
}

/** Head glow discs (outer to inner): radius CSS px and opacity. */
const HEAD_GLOW: readonly (readonly [number, number])[] = [
  [10, 0.1],
  [6, 0.22],
  [3.5, 0.55],
  [2, 1],
];
/** The bright trail behind a reveal's head, CSS px. */
const HEAD_TRAIL = 28;

/** A reveal's glowing heads and bright trail over the new series, at `rv.x`. */
function drawRevealHeads(
  i: LayerInput,
  shown: readonly SeriesFrame[],
  plot: PlotRect,
  y: (v: number) => number,
  colourOf: (s: SeriesFrame) => string,
  rv: LineReveal,
): void {
  const { ctx } = i;
  const t = i.window.fromMs + ((rv.x - plot.x) / plot.width) * (i.window.toMs - i.window.fromMs);
  ctx.save();
  ctx.beginPath();
  ctx.rect(rv.x - HEAD_TRAIL, 0, HEAD_TRAIL, i.cssH);
  ctx.clip();
  // The trail: each series again, wider and translucent, just behind the head.
  ctx.globalAlpha = 0.45;
  for (const s of shown) {
    const cols = lineColumns(s.timestamps, s.values, i.window, plot);
    drawLineSeries(ctx, cols, plot, y, colourOf(s), size['chart-line'] + 1.5);
  }
  ctx.restore();
  for (const s of shown) {
    const v = valueAt(s, t);
    if (!Number.isFinite(v)) continue;
    const cy = y(v);
    if (!(cy >= plot.y - 2 && cy <= plot.y + plot.height + 2)) continue;
    for (const [r, a] of HEAD_GLOW) {
      ctx.fillStyle = withAlpha(colourOf(s), a);
      ctx.beginPath();
      ctx.arc(rv.x, cy, r, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

/** The opacity of the other series under a 2D hover's emphasis (#535; the engine's). */
export const HOVER_DIMMED = 0.6;

/** The hovered series' line width against the others' (#535; the engine's). */
export const HOVER_WIDTH_SCALE = 1.5;

/** A scratch canvas and its context (ADR-0032). */
export interface DimScratch {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: Ctx2D;
}

/** The scratch released to 0×0 (its memory freed), unless it already is. */
export function releaseScratch(sc: DimScratch | null | undefined): void {
  if (sc === null || sc === undefined) return;
  if (sc.canvas.width !== 0) sc.canvas.width = 0;
  if (sc.canvas.height !== 0) sc.canvas.height = 0;
}

/**
 * ADR-0032: the unmatched series, drawn by the unchanged `drawLineSeries` at alpha 1 onto the
 * scratch at the layer's device size (cleared under identity first; drawn under the DPR transform
 * and the layer's own conditional clip, inside one `save`/`restore`), then composited once onto
 * the layer at `dimmed` under identity, inside `save`/`restore`, so later marks keep the DPR
 * transform and alpha 1.
 */
function drawDimmed(
  i: LayerInput,
  sc: DimScratch,
  plot: PlotRect,
  draw: (ctx: Ctx2D) => void,
  alpha: number,
): void {
  const dpr = i.dpr ?? 1;
  const w = Math.max(0, Math.round(i.cssW * dpr));
  const h = Math.max(0, Math.round(i.cssH * dpr));
  if (sc.canvas.width !== w) sc.canvas.width = w;
  if (sc.canvas.height !== h) sc.canvas.height = h;
  const s = sc.ctx;
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.clearRect(0, 0, w, h);
  s.save();
  s.setTransform(dpr, 0, 0, dpr, 0, 0);
  s.globalAlpha = 1;
  clipped({ ...i, ctx: s }, plot, () => {
    draw(s);
  });
  s.restore();
  const ctx = i.ctx;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = alpha;
  ctx.drawImage(sc.canvas, 0, 0);
  ctx.restore();
}

/** What picking and the overlay need from the last layer draw. */
export type PickModel =
  | {
      readonly kind: 'line';
      readonly ref: Float64Array;
      /** As drawn: a stacked series' values are its tops (T27-004). */
      readonly series: readonly SeriesFrame[];
      /** Each series' own values on its drawn times when stacked (the rows' `value`); absent = none stacked. */
      readonly raw?: readonly Float64Array[];
      readonly y: (v: number) => number;
    }
  | {
      readonly kind: 'bars';
      /** The buckets' starts: the data's, or the drawn bars' when they are of several steps (#849). */
      readonly ref: Float64Array;
      readonly series: readonly SeriesFrame[];
      readonly categoryLabel: string;
      /** From a step's start to the time shown for it (`stepMs` of the spec; 0 for counts). */
      readonly lag: number;
      readonly y: (v: number) => number;
      /** The bars as drawn (`mergeBars`): click picking. */
      readonly drawn: {
        readonly ts: Float64Array;
        /** The start of the step each bar shows. */
        readonly at: Float64Array;
        /** In stack (shown) order, with the shown series' keys. */
        readonly series: readonly SeriesFrame[];
        readonly lastEnd: number | undefined;
      };
    }
  | {
      readonly kind: 'heatmap';
      /** The columns' starts, as drawn (`mergeBuckets`). */
      readonly ref: Float64Array;
      /** The last column's end. */
      readonly toMs: number;
      /** The steps of each column when some share a pixel. */
      readonly steps: Uint32Array | undefined;
      readonly heatmap: HeatmapFrame;
      readonly scale: BucketScale;
      readonly unit: Unit;
    }
  | BarPick
  | StatePick
  | HistPick;

export interface LayerModel {
  readonly summary: FrameSummary;
  readonly pick: PickModel | null;
  /** The value-label band width the layout used. */
  readonly labelW: number;
  /** The value axis mapping domain (line, bars); null for heatmap and stat. */
  readonly valueDomain: ValueRange | null;
  /** True when the layout used `i.band`. */
  readonly bandHeld: boolean;
  /** A stat: the number and the sparkline range it drew (a refresh motion starts from them). */
  readonly stat?: StatShown;
}

interface AxisLabel {
  readonly y: number;
  readonly label: string;
  /** Drawn whole inside the plot on a chip: no form of it fits the held band (#93). */
  readonly chip: boolean;
}

const isPlotEmpty = (p: PlotRect): boolean => !(p.width > 0) || !(p.height > 0);

/** The event label band of the layer (ADR-0023): 0 for stat and for a frame without events. */
const bandOf = (i: LayerInput): number => eventBandOf(i.spec.kind, i.events);

function xOf(plot: PlotRect, w: TimeWindow, t: number): number {
  return plot.x + ((t - w.fromMs) / (w.toMs - w.fromMs)) * plot.width;
}

function labelWidth(ctx: Ctx2D, labels: readonly string[]): number {
  ctx.font = AXIS_FONT;
  let w = 0;
  for (const l of labels) w = Math.max(w, ctx.measureText(l).width);
  return Math.ceil(w);
}

/** Per context: the minimum band of each unit (`minValueBand`). */
const bandCache = new WeakMap<Ctx2D, Map<string, number>>();

/**
 * ceil(max measureText(compactSamples(unit))) in `AXIS_FONT`: the narrowest value-label band, so a
 * whole compact label always fits (T02-011). Cached per context and unit key.
 */
export function minValueBand(ctx: Ctx2D, unit: Unit): number {
  let m = bandCache.get(ctx);
  if (m === undefined) {
    m = new Map();
    bandCache.set(ctx, m);
  }
  const key = JSON.stringify(unit);
  let w = m.get(key);
  if (w === undefined) {
    w = labelWidth(ctx, compactSamples(unit));
    m.set(key, w);
  }
  return w;
}

/** Drops the cached minimum bands of `ctx` (its fonts changed). */
export function forgetValueBands(ctx: Ctx2D): void {
  bandCache.delete(ctx);
}

interface HeldLabel {
  /** Empty when no form of the label fits the band or the plot: nothing is drawn for it. */
  readonly text: string;
  readonly chip: boolean;
}

/**
 * Per tick: the full label when it fits `band`, else the compact one; else a chip inside the plot,
 * whose text is the full label when it fits `room` (the plot width), else the compact one; else
 * the label is omitted (never past the plot's edge, never partial: T02-011).
 */
function heldLabels(
  ctx: Ctx2D,
  ticks: readonly number[],
  unit: Unit,
  band: number,
  room = Infinity,
): HeldLabel[] {
  ctx.font = AXIS_FONT;
  return ticks.map((t) => {
    const full = formatValue(t, unit);
    const fullW = ctx.measureText(full).width;
    if (fullW <= band) return { text: full, chip: false };
    const compact = formatCompact(t, unit);
    const compactW = ctx.measureText(compact).width;
    if (compactW <= band) return { text: compact, chip: false };
    if (fullW <= room) return { text: full, chip: true };
    if (compactW <= room) return { text: compact, chip: true };
    // No form fits even the plot: T02-011 omits the label (its gridline remains).
    return { text: '', chip: false };
  });
}

/**
 * Labels for a held band: per tick, the full label when it measures ≤ band, else `formatCompact`;
 * null when some compact label still measures > band (the layer then chips that label, #93).
 */
export function holdLabels(
  ctx: Ctx2D,
  ticks: readonly number[],
  unit: Unit,
  band: number,
): string[] | null {
  const l = heldLabels(ctx, ticks, unit, band);
  return l.some((x) => x.chip) ? null : l.map((x) => x.text);
}

/** The tick labels and the band they need: held (`i.band`) or measured (at least the minimum). */
function axisTexts(
  i: LayerInput,
  ticks: readonly number[],
  unit: Unit,
  extra: readonly string[] = [],
): { texts: HeldLabel[]; width: number; held: boolean } {
  if (i.band !== null) {
    const room = layoutPlot(i.spec.kind, i.cssW, i.cssH, i.band, bandOf(i)).width;
    const texts = heldLabels(i.ctx, ticks, unit, i.band, room);
    for (const e of extra) texts.push({ text: e, chip: false });
    return { texts, width: i.band, held: true };
  }
  const plain = [...ticks.map((t) => formatValue(t, unit)), ...extra];
  const width = Math.max(labelWidth(i.ctx, plain), i.minBand);
  return { texts: plain.map((text) => ({ text, chip: false })), width, held: false };
}

/**
 * Value labels (and grid lines when `grid`), then the time axis along the plot bottom, under the alert
 * lanes' `band` (#526 part B).
 */
export function drawAxes(
  i: LayerInput,
  plot: PlotRect,
  values: readonly AxisLabel[],
  grid: boolean,
  band = laneBandOf(i.spec),
): void {
  const { ctx, colours } = i;
  ctx.font = AXIS_FONT;
  if (grid) {
    ctx.fillStyle = colours.grid;
    for (const v of values) ctx.fillRect(plot.x, Math.round(v.y), plot.width, 1);
  }
  ctx.fillStyle = colours.axisText;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const labelX = plot.x - size['chart-tick'] - space['1'];
  for (const v of values) if (!v.chip && v.label !== '') ctx.fillText(v.label, labelX, v.y);
  const ticks = timeTicks({
    fromMs: i.window.fromMs,
    toMs: i.window.toMs,
    widthPx: plot.width,
    timeZone: i.timeZone,
    measure: (s) => ctx.measureText(s).width,
    minGapPx: space['2'],
  });
  const bottom = plot.y + plot.height + band;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const t of ticks) {
    const x = Math.round(plot.x + t.x);
    ctx.fillRect(x, bottom, 1, size['chart-tick']);
    ctx.fillText(t.label, plot.x + t.x, bottom + size['chart-tick'] + space['1']);
  }
}

/**
 * Value labels no form of which fits the held band: whole, inside the plot, the text's left edge
 * at `plot.x + space.1`, over the marks on a chip (the tooltip surface and corner radius, padding
 * `space.1`; T02-011 as amended by #93).
 */
function drawChips(i: LayerInput, plot: PlotRect, values: readonly AxisLabel[]): void {
  const { ctx } = i;
  const h = LABEL_HEIGHT;
  ctx.font = AXIS_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const v of values) {
    if (!v.chip) continue;
    const textW = ctx.measureText(v.label).width;
    // The padding shrinks, down to zero, so the chip stays inside the plot (the label fits it).
    const pad = Math.max(0, Math.min(space['1'], (plot.width - textW) / 2));
    const w = textW + 2 * pad;
    const r = Math.min(radius.default, h / 2, w / 2);
    const x0 = plot.x;
    const y0 = v.y - h / 2;
    ctx.fillStyle = i.colours.chip;
    ctx.beginPath();
    ctx.moveTo(x0 + r, y0);
    ctx.lineTo(x0 + w - r, y0);
    ctx.arc(x0 + w - r, y0 + r, r, -Math.PI / 2, 0);
    ctx.lineTo(x0 + w, y0 + h - r);
    ctx.arc(x0 + w - r, y0 + h - r, r, 0, Math.PI / 2);
    ctx.lineTo(x0 + r, y0 + h);
    ctx.arc(x0 + r, y0 + h - r, r, Math.PI / 2, Math.PI);
    ctx.lineTo(x0, y0 + r);
    ctx.arc(x0 + r, y0 + r, r, Math.PI, (3 * Math.PI) / 2);
    ctx.fill();
    ctx.fillStyle = i.colours.axisText;
    ctx.fillText(v.label, x0 + pad, v.y);
  }
}

/** Runs `marks` clipped to the plot when the value axis is manual (#93), else as is. */
function clipped(i: LayerInput, plot: PlotRect, marks: () => void): void {
  if (i.valueRange === null) {
    marks();
    return;
  }
  const { ctx } = i;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  marks();
  ctx.restore();
}

/**
 * One line series: per drawn column a vertex at its first and at its last value, one 1-px span per
 * NaN-free run of a dense column, and a dot for a lone sample no join reaches. The join from the
 * previous drawn column's last to this one's first breaks only where a NaN lies between them
 * (`gapLead`), and the line breaks inside a column only at a NaN between its first and last
 * (`gapInner`): the engine's rule (#282 Part 2b §4.2, A.15.2).
 */
export function drawLineSeries(
  ctx: Ctx2D,
  cols: readonly (Column | null)[],
  plot: PlotRect,
  y: (v: number) => number,
  colour: string | CanvasGradient,
  lineWidth: number,
): void {
  ctx.fillStyle = colour;
  for (const c of cols) {
    if (c === null || c.count <= 1) continue;
    for (const r of c.runs) {
      const top = y(r.max);
      ctx.fillRect(plot.x + c.x, top, 1, Math.max(1, y(r.min) - top));
    }
  }
  ctx.strokeStyle = colour;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  const dots: Column[] = [];
  // Columns without a sample are skipped: the path joins the nearest drawn columns.
  const drawn = cols.filter((c): c is Column => c !== null);
  drawn.forEach((c, k) => {
    const next = drawn[k + 1];
    const joinIn = k > 0 && !c.gapLead;
    const joinOut = next !== undefined && !next.gapLead;
    const vx = plot.x + c.x + 0.5;
    if (!joinIn && !joinOut && c.count === 1) {
      dots.push(c);
      return;
    }
    if (joinIn) ctx.lineTo(vx, y(c.first));
    else ctx.moveTo(vx, y(c.first));
    if (c.gapInner) ctx.moveTo(vx, y(c.last));
    else ctx.lineTo(vx, y(c.last));
  });
  ctx.stroke();
  for (const c of dots) {
    ctx.beginPath();
    ctx.arc(plot.x + c.x + 0.5, y(c.last), lineWidth, 0, 2 * Math.PI);
    ctx.fill();
  }
}

const ALL_PARTS: StyledParts = { strokes: true, points: true };
const POINTS_ONLY: StyledParts = { strokes: false, points: true };

/**
 * The series of `st` in the spec's draw style (T27-001, `drawStyle.ts`), each at `alphaOf` of its
 * colour, clipped to the plot.
 */
function styledMarks(
  i: LayerInput,
  plot: PlotRect,
  domain: ValueRange,
  st: StackedFrame,
  colourOf: (s: SeriesFrame) => string,
  alphaOf: (s: SeriesFrame) => number,
  parts: StyledParts,
): void {
  const style = styleOf(i.spec);
  const { ctx } = i;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  st.series.forEach((s, k) => {
    const ss = {
      ts: s.timestamps,
      vs: s.values,
      base: st.bases[k] ?? null,
      colour: colourOf(s),
      alpha: alphaOf(s),
    };
    drawStyledSeries(ctx, ss, style, i.window, plot, domain, parts);
  });
  ctx.restore();
}

interface ValueAxis {
  readonly plot: PlotRect;
  readonly y: (v: number) => number;
  readonly labels: AxisLabel[];
  readonly domain: ValueRange;
  readonly labelW: number;
  readonly held: boolean;
  /** A line's axes (T27-006, `axesLayout.ts`): `domain` and `y` in the primary axis's scale units. */
  readonly ax?: LineAxes;
}

/** The value axis of line and bars: auto from the data, or the manual range (#93). */
function valueAxis(i: LayerInput, dataMin: number, dataMax: number, unit: Unit): ValueAxis {
  const height = layoutPlot(i.spec.kind, i.cssW, i.cssH, 0, bandOf(i), laneBandOf(i.spec)).height;
  const base = tickBase(unit);
  const r = i.valueRange;
  let ticks: readonly number[];
  let domain: ValueRange;
  if (r !== null) {
    const tol = 1e-9 * (r.max - r.min);
    ticks = valueTicks(r.min, r.max, height, LABEL_HEIGHT, base).ticks.filter(
      (t) => t >= r.min - tol && t <= r.max + tol,
    );
    domain = r;
  } else {
    const vt = valueTicks(Math.min(0, dataMin), dataMax, height, LABEL_HEIGHT, base);
    ticks = vt.ticks;
    domain = { min: vt.min, max: vt.max };
  }
  const { texts, width, held } = axisTexts(i, ticks, unit);
  const plot = layoutPlot(i.spec.kind, i.cssW, i.cssH, width, bandOf(i), laneBandOf(i.spec));
  // Today's arithmetic while the span is finite; halved when it overflows (#97 plan §4.4).
  const y = (v: number): number => tickY(v, domain.min, domain.max, plot.y, plot.height);
  const labels = ticks.map((t, k) => ({
    y: y(t),
    label: texts[k]?.text ?? '',
    chip: texts[k]?.chip ?? false,
  }));
  return { plot, y, labels, domain, labelW: width, held };
}

const axisSummary = (i: LayerInput, a: ValueAxis): FrameSummary['valueAxis'] => ({
  min: (a.ax?.data ?? a.domain).min,
  max: (a.ax?.data ?? a.domain).max,
  manual: i.valueRange !== null,
});

/**
 * The first `MAX_SERIES` series as drawn under the spec's style (T27-004): cached per series list
 * (`stackedOf`), so a list within the cap keeps its identity and its stack across frames. Each
 * axis's series stack on their own, as in the engine.
 */
function drawnSeries(series: readonly SeriesFrame[], spec: VisSpec): StackedFrame {
  const shown = series.length > MAX_SERIES ? series.slice(0, MAX_SERIES) : series;
  // Off the per-frame path of a line with one axis.
  return usesAxes(spec)
    ? stackedOf(shown, styleOf(spec), (key) => seriesSide(spec, key) === 'right')
    : stackedOf(shown, styleOf(spec));
}

/** `st` as drawn on the axes `ax` (T27-006, `scaledFrame`); `st` itself without axes. */
function drawnAs(st: StackedFrame, ax: LineAxes | undefined): StackedFrame {
  return ax === undefined ? st : scaledFrame(st, ax);
}

function lineModel(i: LayerInput, series: readonly SeriesFrame[]) {
  // The series as drawn (T27-004): a stacked series' values are its tops.
  const st = drawnSeries(series, i.spec);
  const shown = st.series;
  const stats = lineStats(shown, i.data.kind === 'series' ? i.data.fit : undefined);
  // The auto domain includes every finite threshold (§4.2); a pin (`valueRange`) wins.
  // A negated line keeps 0 at the top of its auto domain (T27-005).
  const w = negatedExtent(
    withThresholds(stats.min, stats.max, thresholdsOf(i.spec)),
    styleOf(i.spec),
  );
  // T27-006 (#408 on #69 Part 1's per-group axes): a modelled axis, a label or a right group.
  const unit = axisUnitOf(i.spec, 'left');
  const input: LineAxesInput = {
    spec: i.spec,
    cssW: i.cssW,
    cssH: i.cssH,
    eventBand: bandOf(i),
    laneBand: laneBandOf(i.spec),
    pin: i.valueRange,
    fit: i.data.kind === 'series' ? i.data.fit : undefined,
    window: i.window,
    unit,
    rightUnit: axisUnitOf(i.spec, 'right'),
    negate: styleOf(i.spec).negateY === true,
    extentOf: (list) => {
      const ls = lineStats(list, i.data.kind === 'series' ? i.data.fit : undefined);
      return negatedExtent(withThresholds(ls.min, ls.max, thresholdsOf(i.spec)), styleOf(i.spec));
    },
    thresholds: thresholdsOf(i.spec),
    colourOf: (s) => i.colours.series[seriesColourIndex(s)] ?? '',
    measure: (l) => labelWidth(i.ctx, l),
    leftTexts: (ticks, decimals) => {
      // A held band's texts are today's compact ones (the engine's `held_labels`).
      if (decimals === null || i.band !== null) return axisTexts(i, ticks, unit);
      const plain = tickTexts(ticks, unit, decimals);
      const width = Math.max(labelWidth(i.ctx, plain), i.minBand);
      return { texts: plain.map((text) => ({ text, chip: false })), width, held: false };
    },
  };
  const ax = lineAxes(input, st);
  if (ax !== null) {
    const scaled = scaledFrame(st, ax);
    const axis: ValueAxis = {
      plot: ax.plot,
      y: ax.y,
      labels: ax.labels,
      domain: ax.domain,
      labelW: ax.labelW,
      held: ax.held,
      ax,
    };
    // T30-002: the value ramp's default domain is the axis's auto domain in data units, never the
    // pin.
    const auto =
      i.valueRange === null ? ax.data : (lineAxes({ ...input, pin: null }, st)?.data ?? ax.data);
    return { shown: scaled.series, stats, axis, st: scaled, auto };
  }
  const axis = valueAxis(i, w.min, w.max, unit);
  // T30-002: the value ramp's default domain is the axis's auto domain, never the pin.
  const auto = i.valueRange === null ? axis.domain : autoDomain(i, w.min, w.max, unit);
  return { shown, stats, axis, st, auto };
}

/** The auto value domain of a line layer whose axis is pinned (`valueAxis` without the pin). */
function autoDomain(i: LayerInput, dataMin: number, dataMax: number, unit: Unit): ValueRange {
  const height = layoutPlot(i.spec.kind, i.cssW, i.cssH, 0, bandOf(i), laneBandOf(i.spec)).height;
  const vt = valueTicks(Math.min(0, dataMin), dataMax, height, LABEL_HEIGHT, tickBase(unit));
  return { min: vt.min, max: vt.max };
}

/** What `lineAutoDomain` reads: the line layer's inputs that decide its auto value domain. */
export interface AutoDomainInput {
  readonly spec: VisSpec;
  readonly data: FrameData | null;
  readonly cssW: number;
  readonly cssH: number;
  readonly events: readonly EventMarker[];
}

/**
 * The auto value domain a line layer draws for these inputs (the range morph's value tween
 * target, both engines); null for another kind, a pin, no data or no finite value.
 */
export function lineAutoDomain(a: AutoDomainInput): ValueRange | null {
  const { spec, data } = a;
  if (spec.kind !== 'line' || spec.valueRange !== undefined || data?.kind !== 'series') return null;
  // A line with stored axes or a right axis does not tween its value domain (#408).
  if (usesAxes(spec)) return null;
  const st = drawnSeries(data.series, spec);
  const stats = lineStats(st.series, data.fit);
  if (stats.min === null || stats.max === null) return null;
  const w = negatedExtent(withThresholds(stats.min, stats.max, thresholdsOf(spec)), styleOf(spec));
  const height = layoutPlot(
    'line',
    a.cssW,
    a.cssH,
    0,
    eventBandOf('line', a.events),
    laneBandOf(spec),
  ).height;
  if (!(height > 0)) return null;
  const unit = axisUnitOf(spec);
  const vt = valueTicks(Math.min(0, w.min), w.max, height, LABEL_HEIGHT, tickBase(unit));
  return { min: vt.min, max: vt.max };
}

function drawLine(i0: LayerInput, series: readonly SeriesFrame[]): LayerModel {
  const { shown, stats, axis, st, auto } = lineModel(i0, series);
  const { plot, y, labels } = axis;
  const ax = axis.ax;
  // A hard limit (T27-006) clips the marks to the plot as the pin does.
  const i: LayerInput =
    ax?.fixed === true && i0.valueRange === null ? { ...i0, valueRange: ax.data } : i0;
  const excluded =
    ax !== undefined && (ax.excluded.nonPositive > 0 || ax.excluded.outside > 0)
      ? { excluded: ax.excluded }
      : {};
  const base = {
    ...frameSummary(
      'line',
      i.window,
      plot,
      series.length,
      shown.length,
      stats,
      axisSummary(i0, axis),
    ),
    ...excluded,
  };
  // A held span (#304 §A.3): the crosshair and the hover read only the samples inside `fit`, so
  // the keys never walk into the flanks off screen.
  const fit = i.data.kind === 'series' ? i.data.fit : undefined;
  // A stacked or negated series (T27-004, T27-005): the hover shows its raw value.
  const stackedRaw = st.series.some((s, k) => s.values !== st.raw[k]) ? st.raw : undefined;
  const bounds = shown.map((s) =>
    fit === undefined
      ? null
      : ([lowerBound(s.timestamps, fit.fromMs), lowerBound(s.timestamps, fit.toMs, true)] as const),
  );
  const picked = shown.map((s, k) => {
    const b = bounds[k];
    if (b === null || b === undefined) return s;
    return {
      ...s,
      timestamps: s.timestamps.subarray(b[0], b[1]),
      values: s.values.subarray(b[0], b[1]),
    };
  });
  const pick: PickModel = {
    kind: 'line',
    ref: picked[0]?.timestamps ?? new Float64Array(0),
    series: picked,
    ...(stackedRaw === undefined
      ? {}
      : {
          raw: stackedRaw.map((r, k) => {
            const b = bounds[k];
            return b === null || b === undefined ? r : r.subarray(b[0], b[1]);
          }),
        }),
    y,
  };
  const model = (summary: FrameSummary): LayerModel => ({
    summary,
    pick,
    labelW: axis.labelW,
    valueDomain: ax?.data ?? axis.domain,
    bandHeld: axis.held,
  });
  if (isPlotEmpty(plot)) {
    // Nothing dims without a plot (ADR-0032): the scratch goes too.
    releaseScratch(i.scratch);
    return model(base);
  }
  // A board panel's alerts behind the series (#526 part B §3.2, T27-013 (b), (c)): the range areas
  // and the firing tint, before the grid and the marks, as the engine's under-series shapes.
  const alerts = i.spec.kind === 'line' ? i.spec.alerts : undefined;
  if (alerts !== undefined) {
    drawAlertUnder(i.ctx, i.colours.state, plot, i.window, ax?.yData ?? y, alerts);
  }
  drawAxes(i, plot, labels, true);
  if (ax !== undefined) drawAxisExtras(i.ctx, plot, ax, i.colours.axisText);
  // The plot's bottom baseline over the guides (#282 Part 2b §4.2).
  i.ctx.fillStyle = i.colours.axis;
  i.ctx.fillRect(plot.x, Math.round(plot.y + plot.height) - 1, plot.width, 1);
  const matched = matchedKeys(
    i.selection,
    shown.map((s) => s.key),
  );
  const colourOf = (s: SeriesFrame): string => i.colours.series[seriesColourIndex(s)] ?? '';
  // T30-004: the 2D view's colour source (series, the value ramp or the threshold bands).
  // On modelled axes (T27-006) the bands' rows are the thresholds in scale units, the ramp's rows
  // its domain's data values on the axis (T30-002: the ramp follows the axis's scale).
  const colouring = colouringOf(
    i.spec,
    plot,
    axis.domain,
    auto,
    i.colours,
    ax === undefined ? undefined : { lines: linesInScale(thresholdsOf(i.spec), ax), row: ax.yData },
  );
  const coloured = colouring.kind !== 'series';
  const strips = colourStrips(colouring, plot, i.colours.state);
  // The range morph: the series drawn before under the new ones, which are drawn left of the
  // sweep (with their area).
  const rv = matched === null && i.reveal !== undefined && i.reveal !== null ? i.reveal : null;
  const style = styleOf(i.spec);
  // T27-001: the stroke's width, and whether the style draws its own shapes instead of the line.
  const stroke = strokeOf(style);
  const lw = stroke.kind === 'solid' ? stroke.width : size['chart-line'];
  const styled = replacesStroke(style);
  // #535: the hovered series, unless a selection dims or the style replaces the stroke.
  const hovered =
    matched === null &&
    !styled &&
    i.emphasis !== undefined &&
    i.emphasis !== null &&
    shown.some((s) => s.key === i.emphasis)
      ? i.emphasis
      : null;
  if (matched === null && hovered === null) releaseScratch(i.scratch);
  if (rv !== null && rv.prevAlpha > 0) {
    if (styled) {
      const prev = drawnAs(drawnSeries(rv.prev, i.spec), ax);
      styledMarks(i, plot, axis.domain, prev, colourOf, () => rv.prevAlpha, ALL_PARTS);
    } else {
      clipped(i, plot, () => {
        i.ctx.globalAlpha = rv.prevAlpha;
        for (const s of drawnAs(drawnSeries(rv.prev, i.spec), ax).series) {
          const cols = lineColumns(s.timestamps, s.values, i.window, plot);
          drawLineSeries(i.ctx, cols, plot, y, colourOf(s), lw);
        }
        i.ctx.globalAlpha = 1;
      });
    }
  }
  const sweeping = rv !== null && rv.x < plot.x + plot.width;
  if (sweeping) {
    i.ctx.save();
    i.ctx.beginPath();
    i.ctx.rect(0, 0, Math.max(0, rv.x), i.cssH);
    i.ctx.clip();
  }
  if (style.fill === 'auto') {
    // ADR-0036's area is the plain line's: no area under bars, points only or no stroke. Under a
    // colour source its paint is the ramp's or each band's (T30-004).
    if (!styled) {
      const areas = (of: (s: SeriesFrame) => string, paint?: AreaPaint): void => {
        drawAreas(i.ctx, i.spec, i.selection, shown, i.window, plot, axis.domain, of, paint);
      };
      if (colouring.kind === 'value') {
        areas(colourOf, (top) => rampFillGradient(i.ctx, colouring, plot, top, 0));
      } else if (colouring.kind === 'thresholds') {
        for (const b of colouring.bands) {
          const c = i.colours.state[b.state];
          inBand(i.ctx, plot, b, () => {
            areas(() => c);
          });
        }
      } else {
        areas(colourOf);
      }
    }
  } else if (style.fill !== null && drawOf(style).draw !== 'bars') {
    // T27-003: every shown series filled from its base (T27-004) or the floor; under a selection
    // the unmatched fills dim with their lines. The bars draw style takes the opacity as its own.
    const fills = shown.map((s, k) => ({
      polys: bandPolygons(
        s.timestamps,
        s.values,
        st.bases[k] ?? null,
        i.window,
        plot,
        axis.domain,
        interpolationOf(style),
      ),
      colour: colourOf(s),
      alphaMul: matched === null || matched.has(s.key) ? 1 : i.colours.dimmed,
    }));
    const scheme = {
      lines: ax === undefined ? thresholdsOf(i.spec) : linesInScale(thresholdsOf(i.spec), ax),
      direction: thresholdDirectionOf(i.spec),
      state: i.colours.state,
    };
    if (colouring.kind === 'value' || colouring.kind === 'thresholds') {
      drawColouredFills(i.ctx, style.fill, fills, plot, axis.domain, colouring, scheme);
    } else {
      drawFills(i.ctx, style.fill, fills, plot, axis.domain, scheme);
    }
  }
  // T27-003: a `scheme` fill with thresholds strokes each band of the line in its step's state
  // colour too, cut at the same threshold rows as the fill.
  const bands =
    !coloured && style.fill !== 'auto' && style.fill?.gradient === 'scheme'
      ? schemeBands(thresholdsOf(i.spec), thresholdDirectionOf(i.spec), plot, axis.domain)
      : null;
  const sc = i.scratch;
  const dimOf = (s: SeriesFrame): number =>
    matched === null || matched.has(s.key) ? 1 : i.colours.dimmed;
  if (styled) {
    // T27-001: the dashes, dots, bars or points in place of the line (unmatched series dimmed),
    // each scheme band in its state colour (T27-003).
    if (strips !== null) {
      // T30-004: each strip of the plot in its band's or the ramp's colour.
      for (const k of strips) {
        inBand(i.ctx, plot, k.band, () => {
          styledMarks(i, plot, axis.domain, st, () => k.colour, dimOf, ALL_PARTS);
        });
      }
    } else if (bands === null || bands.length < 2) {
      styledMarks(i, plot, axis.domain, st, colourOf, dimOf, ALL_PARTS);
    } else {
      for (const b of bands) {
        i.ctx.save();
        i.ctx.beginPath();
        i.ctx.rect(plot.x - plot.width, b.y0, 3 * plot.width, b.y1 - b.y0);
        i.ctx.clip();
        const bandColour = b.state === null ? null : i.colours.state[b.state];
        styledMarks(
          i,
          plot,
          axis.domain,
          st,
          bandColour === null ? colourOf : () => bandColour,
          dimOf,
          ALL_PARTS,
        );
        i.ctx.restore();
      }
    }
  }
  // The series that stay lit: the selection's matched ones, else the hovered one (#535); the
  // others are dimmed (the hover's at `HOVER_DIMMED`).
  const lit = matched ?? (hovered === null ? null : new Set([hovered]));
  const dimAlpha = matched === null ? HOVER_DIMMED : i.colours.dimmed;
  if (!styled && lit !== null && sc !== null && sc !== undefined) {
    // ADR-0032: the others dimmed together, one layer composited once.
    drawDimmed(
      i,
      sc,
      plot,
      (ctx) => {
        for (const s of shown) {
          if (lit.has(s.key)) continue;
          const cols = lineColumns(s.timestamps, s.values, i.window, plot);
          const strokeIn = (c: string | CanvasGradient): void => {
            drawLineSeries(ctx, cols, plot, y, c, lw);
            drawEdgeSegments(ctx, s, i.window, plot, y, c, lw);
          };
          if (coloured)
            strokeColoured(ctx, colouring, plot, colourOf(s), i.colours.state, strokeIn);
          else strokeBanded(ctx, bands, plot, colourOf(s), i.colours.state, strokeIn);
        }
      },
      dimAlpha,
    );
  }
  const draw = (s: SeriesFrame, colour: string, width: number, banded = true): void => {
    const cols = lineColumns(s.timestamps, s.values, i.window, plot);
    const strokeIn = (c: string | CanvasGradient): void => {
      drawLineSeries(i.ctx, cols, plot, y, c, width);
      // On to the samples past the edges (clipped): a point gliding in enters along its segment.
      drawEdgeSegments(i.ctx, s, i.window, plot, y, c, width);
    };
    // T30-004: the series' colour source (never the focus underlay's).
    if (coloured && banded)
      strokeColoured(i.ctx, colouring, plot, colour, i.colours.state, strokeIn);
    else strokeBanded(i.ctx, banded ? bands : null, plot, colour, i.colours.state, strokeIn);
  };
  clipped(i, plot, () => {
    if (styled) return;
    if (lit === null) {
      for (const s of shown) draw(s, colourOf(s), lw);
      return;
    }
    if (sc === null || sc === undefined) {
      // No scratch (no frame): each other series dimmed.
      i.ctx.globalAlpha = dimAlpha;
      for (const s of shown) if (!lit.has(s.key)) draw(s, colourOf(s), lw);
      i.ctx.globalAlpha = 1;
    }
    if (matched === null) {
      // #535: the hovered series over them, wider.
      for (const s of shown) if (lit.has(s.key)) draw(s, colourOf(s), lw * HOVER_WIDTH_SCALE);
      return;
    }
    // T25-006, ADR-0025 decision 4: then each selected series over a focus underlay 4 px wider.
    for (const s of shown) {
      if (!matched.has(s.key)) continue;
      draw(s, i.colours.focus, lw + 4, false);
      draw(s, colourOf(s), lw);
    }
  });
  // T27-001: a solid line's points, over its strokes.
  const points = (frame: StackedFrame, alphaOf: (s: SeriesFrame) => number): void => {
    if (strips === null) {
      styledMarks(i, plot, axis.domain, frame, colourOf, alphaOf, POINTS_ONLY);
    } else {
      for (const k of strips) {
        inBand(i.ctx, plot, k.band, () => {
          styledMarks(i, plot, axis.domain, frame, () => k.colour, alphaOf, POINTS_ONLY);
        });
      }
    }
  };
  if (!styled && drawOf(style).points !== 'never') points(st, dimOf);
  // T27-009 (c), #526 part B §3.2: the problem series stroked again over every other series, on
  // their drawn geometry (stack tops, their own style and points), unless a selection or a hover
  // emphasises; no fill is drawn again.
  const problem = alerts?.problem ?? [];
  // Never over a transient frame: a range morph's sweep or a crossfade (any reveal).
  if (problem.length > 0 && lit === null && rv === null) {
    const keys = new Set(problem);
    const idx = st.series.flatMap((s, k) => (keys.has(s.key) ? [k] : []));
    if (idx.length > 0) {
      const pick = <T>(xs: readonly T[], none: T): T[] => idx.map((k) => xs[k] ?? none);
      const sub: StackedFrame = {
        ...st,
        series: idx.flatMap((k) => st.series[k] ?? []),
        bases: pick(st.bases, null),
        raw: pick(st.raw, new Float64Array(0)),
      };
      const full = (): number => 1;
      if (styled) {
        if (strips === null) styledMarks(i, plot, axis.domain, sub, colourOf, full, ALL_PARTS);
        else {
          for (const k of strips) {
            inBand(i.ctx, plot, k.band, () => {
              styledMarks(i, plot, axis.domain, sub, () => k.colour, full, ALL_PARTS);
            });
          }
        }
      } else {
        clipped(i, plot, () => {
          for (const s of sub.series) draw(s, colourOf(s), lw);
        });
        if (drawOf(style).points !== 'never') points(sub, full);
      }
    }
  }
  if (sweeping) {
    i.ctx.restore();
    if (rv.head) drawRevealHeads(i, shown, plot, y, colourOf, rv);
  }
  drawSelectionBand(i.ctx, i.colours, plot, i.window, i.selection, i.dpr ?? 1);
  const thresholdLabels = drawThresholds(i, plot, ax?.yData ?? y, thresholdsOf(i.spec));
  const events = layoutEventLabels(i.ctx, plot, i.window, i.events ?? []);
  clipped(i, plot, () => {
    drawEventLines(i, plot, events.lines);
  });
  drawChips(i, plot, labels);
  const eventLabels = drawEventLabels(i, events.labels);
  return model({ ...base, thresholdLabels, eventLabels });
}

/**
 * Bars and heatmap columns: [x, width] of bucket `k` of `ts`, clamped to the plot; null outside.
 * `lastEnd` overrides the last bucket's end (the clipped end reported by `mergeBuckets` and `mergeBars`).
 */
export function bucketSpan(
  plot: PlotRect,
  w: TimeWindow,
  ts: Float64Array,
  k: number,
  lastEnd?: number,
): [number, number] | null {
  const t = ts[k] ?? NaN;
  const end = k + 1 === ts.length && lastEnd !== undefined ? lastEnd : bucketEnd(ts, k, w.toMs);
  const x0 = Math.max(plot.x, Math.round(xOf(plot, w, t)));
  const x1 = Math.min(plot.x + plot.width, Math.round(xOf(plot, w, end)));
  if (!(x1 > x0)) return null;
  return [x0, Math.max(1, x1 - x0 - 1)];
}

/**
 * `bucketSpan` of a time bar or a heatmap's column: the newest has at least 1 px, in the gap after the bar before it, so what
 * goes on now is seen however short its part of a long window is (#849).
 */
export function barSpan(
  plot: PlotRect,
  w: TimeWindow,
  ts: Float64Array,
  k: number,
  lastEnd?: number,
): [number, number] | null {
  const span = bucketSpan(plot, w, ts, k, lastEnd);
  if (span !== null || k + 1 !== ts.length || !((ts[k] ?? NaN) < w.toMs)) return span;
  return bucketEnd(ts, k, w.toMs) < w.toMs ? null : [Math.round(plot.x + plot.width) - 1, 1];
}

/** Category order: `categoryOrder` index, then unlisted categories by name, then key. */
export function orderCategories(
  series: readonly SeriesFrame[],
  label: string,
  order: readonly string[],
): SeriesFrame[] {
  const rank = (s: SeriesFrame): number => {
    const i = order.indexOf(s.labels[label] ?? '');
    return i < 0 ? order.length : i;
  };
  return [...series].sort((a, b) => {
    const d = rank(a) - rank(b);
    if (d !== 0) return d;
    const na = a.labels[label] ?? '';
    const nb = b.labels[label] ?? '';
    if (na !== nb) return na < nb ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/** The narrowest time bar (CSS px) drawn with the gradient and the rounded top; flat below. */
const BAR_SHAPE_MIN = 4;
/** The share of a shaped time bar's bucket left as a gap. */
const BARS_GAP = 0.2;
/** The time bars' top radius. */
const BARS_RADIUS = 2;
/** The alpha of a narrow, flat time bar: no full-saturation slabs. */
const NARROW_ALPHA = 0.85;

interface BarsModel {
  readonly shown: SeriesFrame[];
  readonly ref: Float64Array;
  readonly stats: Stats;
  readonly ts: Float64Array;
  readonly at: Float64Array;
  readonly merged: SeriesFrame[];
  readonly lastEnd: number | undefined;
  /** How bars of several steps are made; absent: each is one step. */
  readonly binned: FrameSummary['binned'];
  readonly axis: ValueAxis;
}

/** The bars' categories, merged buckets and value axis; paints nothing. */
function barsModel(
  i: LayerInput,
  spec: Extract<VisSpec, { kind: 'bars' }>,
  series: readonly SeriesFrame[],
): BarsModel {
  const shown = orderCategories(series, spec.categoryLabel, spec.categoryOrder).slice(
    0,
    MAX_SERIES,
  );
  const ref = shown[0]?.timestamps ?? new Float64Array(0);
  const stats = barStats(shown);
  const c = shown.length;
  // Row-major by time: grid[t·C + c].
  const grid = new Float64Array(ref.length * c);
  shown.forEach((s, k) => {
    s.values.forEach((v, t) => (grid[t * c + k] = v));
  });
  const first = valueAxis(i, stats.min ?? 0, stats.max ?? 0, spec.unit);
  // Only log lines are known to be counts, which add up; of anything else the highest step stays (#849).
  const by: 'sum' | 'highest' = spec.counts === true ? 'sum' : 'highest';
  const m = mergeBars(ref, grid, c, i.window, first.plot, by);
  const { ts, at, values, endMs: lastEnd } = m;
  const binned = m.steps > 1 ? { steps: m.steps, by } : undefined;
  const merged: SeriesFrame[] = shown.map((s, k) => ({
    ...s,
    timestamps: ts,
    values: Float64Array.from({ length: ts.length }, (_, t) => values[t * c + k] ?? NaN),
  }));
  const range = extent(stackedTotals(merged));
  // Only positive values are drawn: the axis has room for them, whatever is under 0 (#849).
  const above = extent(stackedTotals(merged, true));
  // The post-merge stacked totals with 0, widened to every finite threshold (§4.2).
  const w = withThresholds(
    Math.min(range?.min ?? 0, 0),
    Math.max(above?.max ?? 0, 0),
    thresholdsOf(spec),
  );
  const axis = valueAxis(i, w.min, w.max, spec.unit);
  return { shown, ref, stats, ts, at, merged, lastEnd, binned, axis };
}

function drawBars(
  i: LayerInput,
  spec: Extract<VisSpec, { kind: 'bars' }>,
  series: readonly SeriesFrame[],
): LayerModel {
  const { shown, ref, stats, ts, at, merged, lastEnd, binned, axis } = barsModel(i, spec, series);
  const { plot, y, labels } = axis;
  const base = frameSummary(
    'bars',
    i.window,
    plot,
    series.length,
    shown.length,
    stats,
    axisSummary(i, axis),
  );
  const pick: PickModel = {
    kind: 'bars',
    // The pointer and the keyboard read what is drawn (#849).
    ref: binned === undefined ? ref : ts,
    series: binned === undefined ? shown : merged,
    categoryLabel: spec.categoryLabel,
    lag: spec.counts === true ? 0 : (spec.stepMs ?? 0),
    y,
    drawn: { ts, at, series: merged, lastEnd },
  };
  const model = (summary: FrameSummary): LayerModel => ({
    summary: binned === undefined ? summary : { ...summary, binned },
    pick,
    labelW: axis.labelW,
    valueDomain: axis.domain,
    bandHeld: axis.held,
  });
  if (isPlotEmpty(plot)) return model(base);
  const plain = i.plain === true;
  // As a line's (#646): the firing tint behind everything, and the areas, but not on an axis of sums.
  if (spec.alerts !== undefined) {
    const under = binned?.by === 'sum' ? { ...spec.alerts, areas: [] } : spec.alerts;
    drawAlertUnder(i.ctx, i.colours.state, plot, i.window, y, under);
  }
  drawAxes(i, plot, labels, true);
  // The plot's bottom baseline over the guides (#282 Part 2b §4.2).
  i.ctx.fillStyle = i.colours.axis;
  i.ctx.fillRect(plot.x, Math.round(plot.y + plot.height) - 1, plot.width, 1);
  const matched = matchedKeys(
    i.selection,
    shown.map((s) => s.key),
  );
  clipped(i, plot, () => {
    for (let t = 0; t < ts.length; t++) {
      const span = barSpan(plot, i.window, ts, t, lastEnd);
      if (span === null) continue;
      let acc = 0;
      // The stack's top segment carries the rounded value end.
      let topK = -1;
      let total = 0;
      merged.forEach((s, k) => {
        const v = s.values[t] ?? 0;
        if (v > 0) {
          topK = k;
          total += v;
        }
      });
      const shaped = span[1] >= BAR_SHAPE_MIN;
      // A shaped bar leaves about a fifth of its bucket as air, except at a plot edge it is cut by.
      const gap = shaped ? Math.round(BARS_GAP * span[1]) : 0;
      const gl = span[0] > plot.x ? Math.floor(gap / 2) : 0;
      const gr = span[0] + span[1] < plot.x + plot.width - 1 ? gap - Math.floor(gap / 2) : 0;
      const bx = span[0] + gl;
      const bw = span[1] - gl - gr;
      merged.forEach((s, k) => {
        const v = s.values[t] ?? 0;
        if (!(v > 0)) return;
        const top = y(acc + v);
        const h = y(acc) - top;
        // T25-006: unselected segments at `dimmed`; a selected one gets a 2 px inner focus stroke.
        const hit = matched?.has(s.key) === true;
        if (matched !== null) i.ctx.globalAlpha = hit ? 1 : i.colours.dimmed;
        const colour = i.colours.series[seriesColourIndex(shown[k] ?? s)] ?? '';
        const rect = { x: bx, y: top, w: bw, h };
        if (shaped) {
          const ramp = { end: y(total), base: y(0) };
          fillBar(i.ctx, rect, 'top', colour, k === topK ? BARS_RADIUS : 0, plain, false, ramp);
        } else {
          i.ctx.fillStyle = plain ? colour : withAlpha(colour, NARROW_ALPHA);
          i.ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        }
        if (hit) drawFocusRing(i.ctx, i.colours, bx, top, bw, h);
        acc += v;
      });
    }
    if (matched !== null) i.ctx.globalAlpha = 1;
  });
  const thresholdLabels = drawThresholds(i, plot, y, thresholdsOf(spec));
  const events = layoutEventLabels(i.ctx, plot, i.window, i.events ?? []);
  clipped(i, plot, () => {
    drawEventLines(i, plot, events.lines);
  });
  drawChips(i, plot, labels);
  const eventLabels = drawEventLabels(i, events.labels);
  return model({ ...base, thresholdLabels, eventLabels });
}

/** The heatmap's alert band, bucket-axis labels and the width they need (`+Inf` last when there is one). */
function heatmapAxis(i: LayerInput, h: HeatmapFrame, unit: Unit) {
  const empty = h.bounds.length === 0 || h.timestamps.length === 0;
  const band = laneBandOf(i.spec, layoutPlot('heatmap', i.cssW, i.cssH, 0, bandOf(i)).height);
  const plot0 = layoutPlot('heatmap', i.cssW, i.cssH, 0, bandOf(i), band);
  const scale0 = empty ? null : bucketScale(h.bounds, plot0, LABEL_HEIGHT);
  const inf = scale0 !== null && scale0.infBand !== null ? ['+Inf'] : [];
  const { width, held } = axisTexts(i, scale0?.ticks ?? [], unit, inf);
  return { empty, width, held, band };
}

function emptyHeatmap(): HeatmapFrame {
  return {
    timestamps: new Float64Array(0),
    bounds: new Float64Array(0),
    counts: new Float64Array(0),
  };
}

function drawHeatmap(
  i: LayerInput,
  spec: Extract<VisSpec, { kind: 'heatmap' }>,
  h: HeatmapFrame,
): LayerModel {
  const nb = h.bounds.length;
  const stats = heatmapStats(h);
  const { empty, width, held, band } = heatmapAxis(i, h, spec.unit);
  const plot = layoutPlot('heatmap', i.cssW, i.cssH, width, bandOf(i), band);
  const summary: FrameSummary = {
    ...frameSummary('heatmap', i.window, plot, nb, nb, stats, null),
    ...(spec.alerts === undefined ? {} : { alertBand: band }),
  };
  const base = { summary, labelW: width, valueDomain: null, bandHeld: held };
  if (isPlotEmpty(plot)) return { ...base, pick: null };
  // Behind the cells, as their colour is their value (#856). No area: a value has no one place on this axis.
  if (spec.alerts !== undefined) {
    drawAlertUnder(i.ctx, i.colours.state, plot, i.window, () => 0, spec.alerts);
  }
  if (empty) {
    // No cells to draw, but every in-view event is still a line, a label and a hit (§4.2).
    const events = layoutEventLabels(i.ctx, plot, i.window, i.events ?? []);
    drawEventLines(i, plot, events.lines);
    const eventLabels = drawEventLabels(i, events.labels);
    return { ...base, summary: { ...summary, eventLabels }, pick: null };
  }
  const scale = bucketScale(h.bounds, plot, LABEL_HEIGHT);
  const { texts } = axisTexts(i, scale.ticks, spec.unit);
  const labels: AxisLabel[] = scale.ticks.map((t, k) => ({
    y: scale.y(t),
    label: texts[k]?.text ?? '',
    chip: texts[k]?.chip ?? false,
  }));
  if (scale.infBand !== null)
    labels.push({ y: (scale.infBand.y0 + scale.infBand.y1) / 2, label: '+Inf', chip: false });
  drawAxes(i, plot, labels, false, band);
  let ts = h.timestamps;
  let counts = h.counts;
  let lastEnd: number | undefined;
  // The pointer and the keyboard read the columns drawn (#857).
  let seen = h;
  let steps: Uint32Array | undefined;
  let toMs = bucketEnd(ts, ts.length - 1, i.window.toMs);
  if (ts.length > columnCount(plot)) {
    const m = mergeBuckets(ts, counts, nb, i.window, plot);
    ({ ts, counts, steps, endMs: lastEnd, toMs } = m);
    seen = { timestamps: m.at, bounds: h.bounds, counts };
  }
  let maxCount = 0;
  for (const c of counts) if (c > maxCount) maxCount = c;
  for (let t = 0; t < ts.length; t++) {
    const span = barSpan(plot, i.window, ts, t, lastEnd);
    if (span === null) continue;
    for (let b = 0; b < nb; b++) {
      const r = rampIndex(counts[t * nb + b] ?? 0, maxCount);
      if (r === null) continue;
      const row = scale.rows[b];
      const band = row === undefined ? scale.infBand : { y0: row.y1, y1: row.y0 };
      if (band === null) continue;
      i.ctx.fillStyle = i.colours.ramp[r] ?? '';
      i.ctx.fillRect(span[0], band.y0, span[1], band.y1 - band.y0);
    }
  }
  drawSelectionBand(i.ctx, i.colours, plot, i.window, i.selection, i.dpr ?? 1);
  const events = layoutEventLabels(i.ctx, plot, i.window, i.events ?? []);
  drawEventLines(i, plot, events.lines);
  drawChips(i, plot, labels);
  const eventLabels = drawEventLabels(i, events.labels);
  return {
    ...base,
    summary: { ...summary, eventLabels },
    pick: {
      kind: 'heatmap',
      ref: seen.timestamps,
      heatmap: seen,
      toMs,
      steps,
      scale,
      unit: spec.unit,
    },
  };
}

const seriesOf = (d: FrameData): readonly SeriesFrame[] => (d.kind === 'series' ? d.series : []);

/**
 * The band the layer would use for `i` ignoring `i.band`: max(widest full tick label,
 * `i.minBand`), computed as `drawLayer` computes it (bars run the same bucket merge). Paints
 * nothing; 0 for stat.
 */
export function measureValueBand(i: LayerInput): number {
  const m: LayerInput = { ...i, band: null };
  const { spec, data } = m;
  switch (spec.kind) {
    case 'line':
      return lineModel(m, seriesOf(data)).axis.labelW;
    case 'bars':
      return barsModel(m, spec, seriesOf(data)).axis.labelW;
    case 'heatmap':
      return heatmapAxis(m, data.kind === 'heatmap' ? data.heatmap : emptyHeatmap(), spec.unit)
        .width;
    case 'stat':
    case 'barchart':
    case 'pie':
    case 'bargauge':
    case 'geomap':
    case 'stateTimeline':
    case 'histogram':
    case 'gauge':
    case 'bullet':
      return 0;
  }
}

/** The background and the marks of `spec`'s kind. */
export function drawLayer(i: LayerInput): LayerModel {
  i.ctx.fillStyle = i.colours.background;
  i.ctx.fillRect(0, 0, i.cssW, i.cssH);
  const { spec, data } = i;
  switch (spec.kind) {
    case 'line':
      return drawLine(i, seriesOf(data));
    case 'bars':
      return drawBars(i, spec, seriesOf(data));
    case 'heatmap':
      return drawHeatmap(i, spec, data.kind === 'heatmap' ? data.heatmap : emptyHeatmap());
    case 'stat':
      return drawStat(i);
    case 'barchart':
      return data.kind === 'categories'
        ? drawBarchart(i, spec, data.categories, data.coverage)
        : drawBarchart(i, spec, [], EMPTY_COVERAGE);
    case 'pie':
      return data.kind === 'categories'
        ? drawPie(i, spec, data.categories, data.coverage)
        : drawPie(i, spec, [], EMPTY_COVERAGE);
    case 'bargauge':
      return data.kind === 'categories'
        ? drawBargauge(i, spec, data.categories, data.coverage)
        : drawBargauge(i, spec, [], EMPTY_COVERAGE);
    case 'geomap':
      return drawGeomap(i);
    case 'stateTimeline':
      return drawStateTimeline(i, spec, i.tiles ?? null, i.panelId ?? '');
    case 'histogram':
      return drawHistogram(i, spec, i.histogram ?? undefined);
    case 'gauge':
    case 'bullet':
      return drawGaugeTiles(i, spec);
  }
}

/**
 * A geomap draws only its background until its scene lands (#234 Part 2): no marks, no pick, and a
 * summary of the whole canvas with nothing shown.
 */
function drawGeomap(i: LayerInput): LayerModel {
  const plot = layoutPlot('geomap', i.cssW, i.cssH, 0);
  return {
    summary: frameSummary('geomap', i.window, plot, 0, 0, NONE, null),
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}

/** The crosshair, the hovered line values inside the plot and the brush band, over the layer. */
export function drawOverlay(
  ctx: Ctx2D,
  model: LayerModel,
  colours: ThemeColours,
  hover: HoverEvent | null,
  brush: { x0: number; x: number } | null,
): void {
  const { plot } = model.summary;
  if (model.pick?.kind === 'stateTimeline') {
    drawStateOverlay(ctx, model.pick, colours, stateHover(hover), brush);
    return;
  }
  if (hover !== null) {
    ctx.fillStyle = colours.crosshair;
    ctx.fillRect(Math.round(hover.xCss), plot.y, 1, plot.height);
    const pick = model.pick;
    if (pick?.kind === 'line') {
      for (const r of hover.rows) {
        const y = pick.y(r.drawn ?? r.value);
        // A manual value axis can leave a value outside the plot (#93): no dot there.
        if (!(y >= plot.y && y <= plot.y + plot.height)) continue;
        ctx.fillStyle = colours.series[r.colourIndex ?? 0] ?? '';
        ctx.beginPath();
        ctx.arc(hover.xCss, y, size['chart-line'] * 2, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  }
  if (brush !== null) {
    ctx.fillStyle = colours.brush;
    ctx.fillRect(Math.min(brush.x0, brush.x), plot.y, Math.abs(brush.x - brush.x0), plot.height);
  }
}

/** `h` when it is a state timeline's hover (it carries a `segment` item), else null. */
function stateHover(h: HoverEvent | null): StateHoverEvent | null {
  return h !== null && 'item' in h && h.item.kind === 'segment' ? (h as StateHoverEvent) : null;
}
