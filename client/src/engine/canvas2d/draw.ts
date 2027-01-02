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
import { axisUnitOf, drawnOf, negatesAny, type StackedFrame } from '../../vis/style';
import { negatedExtent } from '../../vis/drawStyle';
import {
  drawAxisExtras,
  lineAxes,
  type LineAxes,
  type LineAxesInput,
  scaledFrame,
  usesAxes,
} from './axesLayout';
import { fillBar } from './barFill';
import { bucketScale, type BucketScale } from './bucketScale';
import { bucketEnd, columnCount, mergeBars, mergeBuckets } from './columns';
import type { Ctx2D } from './ctx';
import {
  AXIS_FONT,
  LABEL_HEIGHT,
  laneBandOf,
  layoutPlot,
  MIN_PLOT_WIDTH,
  SPARK_MIN_H,
  STAT_FONT,
  STAT_HEAD,
} from './layout';
import { drawAlertUnder } from './alertUnder';
import {
  clipped,
  drawLineMarks,
  releaseScratch,
  type DimScratch,
  type LineReveal,
} from './lineMarks';
import { rampIndex, seriesColourOf, withAlpha, type ThemeColours } from './palette';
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
import { drawThresholds, thresholdsOf, withThresholds } from './thresholdMark';
import { timeTicks } from './timeTicks';
import { tickBase, tickY, valueTicks } from './valueTicks';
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

/** A line layer's marks (`lineMarks.ts`). */
export {
  drawLineSeries,
  HOVER_DIMMED,
  HOVER_WIDTH_SCALE,
  releaseScratch,
  valueAt,
  type DimScratch,
  type LineReveal,
} from './lineMarks';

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

/** What picking and the overlay need from the last layer draw. */
export type PickModel =
  | {
      readonly kind: 'line';
      readonly ref: Float64Array;
      /** As drawn: a stacked series' values are its tops (T27-004). */
      readonly series: readonly SeriesFrame[];
      /** Each series' own values on its drawn times when stacked (the rows' `value`); absent = none stacked. */
      readonly raw?: readonly Float64Array[];
      /** The colour index each is drawn in; absent: its key's or level's. */
      readonly colourOf?: (s: SeriesFrame) => number;
      readonly y: (v: number) => number;
    }
  | {
      readonly kind: 'bars';
      /** The buckets' starts: the data's, or the drawn bars' when they are of several steps (#849). */
      readonly ref: Float64Array;
      readonly series: readonly SeriesFrame[];
      readonly categoryLabel: string;
      /** The colour index each is drawn in; absent: its key's or level's. */
      readonly colourOf?: (s: SeriesFrame) => number;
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

const noBand = (n: number): { texts: HeldLabel[]; width: number } => ({
  texts: Array.from({ length: n }, () => ({ text: '', chip: false })),
  width: 0,
});

/** `plain` with the band it needs (at least the minimum), or neither where no plot is left beside it. */
function measuredTexts(
  i: LayerInput,
  plain: readonly string[],
): { texts: HeldLabel[]; width: number; held: boolean } {
  const width = Math.max(labelWidth(i.ctx, plain), i.minBand);
  if (layoutPlot(i.spec.kind, i.cssW, i.cssH, width).width < MIN_PLOT_WIDTH)
    return { ...noBand(plain.length), held: false };
  return { texts: plain.map((text) => ({ text, chip: false })), width, held: false };
}

/** The tick labels and the band they need: held (`i.band`) or measured (at least the minimum). */
function axisTexts(
  i: LayerInput,
  ticks: readonly number[],
  unit: Unit,
  extra: readonly string[] = [],
): { texts: HeldLabel[]; width: number; held: boolean } {
  if (i.band !== null) {
    // Held without a band (a chart too small for one): no labels, nor chips.
    if (i.band <= 0) return { ...noBand(ticks.length + extra.length), held: true };
    const room = layoutPlot(i.spec.kind, i.cssW, i.cssH, i.band, bandOf(i)).width;
    const texts = heldLabels(i.ctx, ticks, unit, i.band, room);
    for (const e of extra) texts.push({ text: e, chip: false });
    return { texts, width: i.band, held: true };
  }
  const plain = [...ticks.map((t) => formatValue(t, unit)), ...extra];
  return measuredTexts(i, plain);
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
 * The first `MAX_SERIES` series as drawn, each in its style (T27-004, #565): cached per series list
 * (`stackedOf`), so a list within the cap keeps its identity and its stack across frames. Each
 * axis's series stack on their own, as in the engine.
 */
function drawnSeries(series: readonly SeriesFrame[], spec: VisSpec): StackedFrame {
  const shown = series.length > MAX_SERIES ? series.slice(0, MAX_SERIES) : series;
  return drawnOf(shown, spec);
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
  const negates = (list: readonly SeriesFrame[]): boolean => negatesAny(i.spec, list);
  const w = negatedExtent(
    withThresholds(stats.min, stats.max, thresholdsOf(i.spec)),
    negates(shown),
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
    negates,
    extentOf: (list) => {
      const ls = lineStats(list, i.data.kind === 'series' ? i.data.fit : undefined);
      return negatedExtent(withThresholds(ls.min, ls.max, thresholdsOf(i.spec)), negates(list));
    },
    thresholds: thresholdsOf(i.spec),
    colourOf: (s) => i.colours.series[seriesColourOf(i.spec, s)] ?? '',
    measure: (l) => labelWidth(i.ctx, l),
    leftTexts: (ticks, decimals) => {
      // A held band's texts are today's compact ones (the engine's `held_labels`).
      if (decimals === null || i.band !== null) return axisTexts(i, ticks, unit);
      return measuredTexts(i, tickTexts(ticks, unit, decimals));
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
  const w = negatedExtent(
    withThresholds(stats.min, stats.max, thresholdsOf(spec)),
    negatesAny(spec, st.series),
  );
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
    colourOf: (s) => seriesColourOf(i.spec, s),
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
  drawLineMarks(i, {
    st,
    plot,
    y,
    domain: axis.domain,
    auto,
    ax,
    drawn: (series) => drawnAs(drawnSeries(series, i.spec), ax),
  });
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
    colourOf: (s) => seriesColourOf(spec, s),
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
        const colour = i.colours.series[seriesColourOf(i.spec, shown[k] ?? s)] ?? '';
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
  /** The one series with a dot (T27-016; null: none); absent: every row has one. */
  dot?: string | null,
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
        if (dot !== undefined && r.key !== dot) continue;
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

/**
 * The series whose dot is drawn when only one is (T27-016; the engine's `Dots::one`): the hovered line, else the nearest
 * row; of the keyboard the host's emphasised series, its selected row.
 */
export function dotOf(h: HoverEvent | null, host: string | null): string | null {
  if (h === null || h.tMs === null || 'item' in h) return null;
  return h.source === 'keyboard' ? host : (h.lane ?? h.nearest ?? null);
}

/** `h` when it is a state timeline's hover (it carries a `segment` item), else null. */
function stateHover(h: HoverEvent | null): StateHoverEvent | null {
  return h !== null && 'item' in h && h.item.kind === 'segment' ? (h as StateHoverEvent) : null;
}
