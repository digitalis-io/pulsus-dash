/**
 * A line's value axes on Canvas 2D (T27-006; #408): the left and right axis models of
 * `vis/axes.ts` for the drawn series, their label bands and titles beside the plot, the series in
 * the left axis's plot units, and the note of what the axes do not show. The engine's
 * `dash_scene::build` lays out the same (`layer.json`'s `line-log` and `line-two-axes`).
 *
 * A line spec takes this path when it has `axes` or a series bound to the right; without either,
 * `draw.ts` keeps today's value axis unchanged. The left axis takes the left-bound and `hidden`
 * series and the thresholds, the right one the series bound right (drawn when one is shown and its
 * placement is not `hidden`). With both drawn, each axis's ticks and title take its first series'
 * colour (VIZ-019). A label (title) is drawn turned −90° in a band of one label line and `space.1`
 * outside the tick labels.
 */
import { space, size } from '../../styles/tokens';
import { formatTick, tickBase } from '../../i18n/format';
import {
  axisExclusions,
  plotUnits,
  resolveAxis,
  toScale,
  type AxisModel,
  type Exclusions,
} from '../../vis/axes';
import { negatedExtent } from '../../vis/drawStyle';
import type { StackedFrame } from '../../vis/style';
import type { SeriesFrame } from '../../data/frames';
import type {
  AxisSpec,
  LineStyle,
  PlotRect,
  ThresholdLine,
  TimeWindow,
  Unit,
  ValueRange,
  VisSpec,
} from '../api';
import type { Ctx2D } from './ctx';
import { AXIS_FONT, LABEL_HEIGHT, layoutPlot } from './layout';
import { lowerBound } from './summary';
import { tickY } from './valueTicks';

/** The side a series is drawn on: its `seriesStyle` axis, else the spec style's; `hidden` = left. */
export function seriesSide(spec: VisSpec, key: string): 'left' | 'right' {
  if (spec.kind !== 'line') return 'left';
  const a = spec.seriesStyle?.[key]?.axis ?? spec.style?.axis ?? 'left';
  return a === 'right' ? 'right' : 'left';
}

/** Whether a line spec draws through `lineAxes`: it has axes or a series bound right. */
export function usesAxes(spec: VisSpec): boolean {
  if (spec.kind !== 'line') return false;
  if ((spec.axes?.length ?? 0) > 0 || spec.style?.axis === 'right') return true;
  return Object.values(spec.seriesStyle ?? {}).some((s: LineStyle) => s.axis === 'right');
}

/** The stored axis of `side` (the first one), or null. */
export function axisOf(spec: VisSpec, side: 'left' | 'right'): AxisSpec | null {
  return spec.kind === 'line' ? (spec.axes?.find((a) => a.side === side) ?? null) : null;
}

/** One tick label. */
export interface TickLabel {
  readonly y: number;
  readonly label: string;
  readonly chip: boolean;
}

/** The tick texts of the left axis: `draw.ts`'s held or measured texts. */
export type LeftTexts = (
  ticks: readonly number[],
  decimals: number | null,
) => { texts: { text: string; chip: boolean }[]; width: number; held: boolean };

/** A line's laid-out axes. */
export interface LineAxes {
  readonly plot: PlotRect;
  /** The y of a plot-units value. */
  readonly y: (u: number) => number;
  /** The y of a left-axis data value (the thresholds). */
  readonly yData: (v: number) => number;
  readonly labels: TickLabel[];
  /** The plot-units domain the marks are drawn on. */
  readonly domain: ValueRange;
  /** The left axis's domain in data units (the summary, the pin, the camera). */
  readonly data: ValueRange;
  readonly labelW: number;
  readonly held: boolean;
  readonly left: AxisModel;
  readonly right: AxisModel | null;
  /** The right axis's tick labels, x and colours; null when it is not drawn. */
  readonly rightLabels: readonly TickLabel[] | null;
  readonly leftVisible: boolean;
  readonly leftTitle: string;
  readonly rightTitle: string;
  readonly rightLabelW: number;
  /** Each axis's colour when both are drawn (VIZ-019); null: the axis text colour. */
  readonly leftColour: string | null;
  readonly rightColour: string | null;
  /** A hard limit fixes an axis: the marks are clipped to the plot. */
  readonly fixed: boolean;
  readonly excluded: Exclusions;
  /** Per drawn series: its side. */
  readonly sides: readonly ('left' | 'right')[];
}

/** The finite extent and the positive extent of `series` (inside `fit` when given). */
function extents(
  series: readonly SeriesFrame[],
  fit: TimeWindow | undefined,
): { all: ValueRange | null; positive: ValueRange | null } {
  let min = Infinity;
  let max = -Infinity;
  let pmin = Infinity;
  let pmax = -Infinity;
  for (const s of series) {
    const lo = fit === undefined ? 0 : lowerBound(s.timestamps, fit.fromMs);
    const hi = fit === undefined ? s.values.length : lowerBound(s.timestamps, fit.toMs, true);
    for (let k = lo; k < hi; k++) {
      const v = s.values[k] ?? NaN;
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
      if (v > 0) {
        if (v < pmin) pmin = v;
        if (v > pmax) pmax = v;
      }
    }
  }
  return {
    all: min === Infinity ? null : { min, max },
    positive: pmin === Infinity ? null : { min: pmin, max: pmax },
  };
}

/** `e` widened to every finite threshold value. */
function withLines(e: ValueRange | null, lines: readonly ThresholdLine[], log: boolean) {
  let lo = e?.min ?? Infinity;
  let hi = e?.max ?? -Infinity;
  for (const l of lines) {
    if (!Number.isFinite(l.value) || (log && !(l.value > 0))) continue;
    if (l.value < lo) lo = l.value;
    if (l.value > hi) hi = l.value;
  }
  return lo === Infinity ? null : { min: lo, max: hi };
}

/** What `lineAxes` reads. */
export interface LineAxesInput {
  readonly spec: VisSpec;
  readonly cssW: number;
  readonly cssH: number;
  readonly eventBand: number;
  readonly pin: ValueRange | null;
  readonly fit: TimeWindow | undefined;
  readonly window: TimeWindow;
  readonly unit: Unit;
  readonly style: LineStyle;
  readonly thresholds: readonly ThresholdLine[];
  readonly minBand: number;
  readonly colourOf: (s: SeriesFrame) => string;
  readonly measure: (labels: readonly string[]) => number;
  readonly leftTexts: LeftTexts;
}

/** The axes of the drawn series `st` (data units), laid out (see the module comment). */
export function lineAxes(a: LineAxesInput, st: StackedFrame): LineAxes {
  const { spec } = a;
  const sides = st.series.map((s) => seriesSide(spec, s.key));
  const leftSeries = st.series.filter((_, k) => sides[k] === 'left');
  const rightSeries = st.series.filter((_, k) => sides[k] === 'right');
  const leftSpec = axisOf(spec, 'left');
  const rightSpec = axisOf(spec, 'right');
  const height = layoutPlot('line', a.cssW, a.cssH, 0, a.eventBand).height;
  const base = tickBase(a.unit);
  const le = extents(leftSeries, a.fit);
  const lAll = withLines(le.all, a.thresholds, false);
  // A negated linear line keeps 0 at the top of its auto domain (T27-005).
  const lExtent =
    lAll === null || (leftSpec?.scale.kind !== undefined && leftSpec.scale.kind !== 'linear')
      ? lAll
      : negatedExtent(lAll, a.style);
  const left = resolveAxis({
    spec: leftSpec,
    pin: a.pin,
    extent: lExtent,
    positive: withLines(le.positive, a.thresholds, true),
    height,
    labelHeight: LABEL_HEIGHT,
    base,
  });
  let right: AxisModel | null = null;
  if (rightSeries.length > 0) {
    const re = extents(rightSeries, a.fit);
    right = resolveAxis({
      spec: rightSpec,
      pin: null,
      extent: re.all,
      positive: re.positive,
      height,
      labelHeight: LABEL_HEIGHT,
      base,
    });
  }
  const leftVisible = leftSpec?.placement !== 'hidden';
  const rightVisible = right !== null && rightSpec?.placement !== 'hidden';
  const titleBand = LABEL_HEIGHT + space['1'];
  const leftTitle = leftVisible ? (leftSpec?.label ?? '') : '';
  const rightTitle = rightVisible ? (rightSpec?.label ?? '') : '';
  const lt = a.leftTexts(left.ticks, leftSpec?.decimals ?? null);
  const leftW = (leftVisible ? lt.width : 0) + (leftTitle === '' ? 0 : titleBand);
  const rightTexts =
    right === null
      ? []
      : right.ticks.map((t) => formatTick(t, a.unit, rightSpec?.decimals ?? null));
  const rightLabelW = rightVisible ? Math.max(a.measure(rightTexts), a.minBand) : 0;
  const rightW = rightVisible
    ? size['chart-tick'] + space['1'] + rightLabelW + (rightTitle === '' ? 0 : titleBand)
    : 0;
  const plot = layoutPlot('line', a.cssW, a.cssH, leftW, a.eventBand, rightW);
  const domain = { min: left.lo, max: left.hi };
  const y = (u: number): number => tickY(u, left.lo, left.hi, plot.y, plot.height);
  const yData = (v: number): number => y(toScale(v, left.scale));
  const labels = leftVisible
    ? left.at.map((u, k) => ({
        y: y(u),
        label: lt.texts[k]?.text ?? '',
        chip: lt.texts[k]?.chip ?? false,
      }))
    : [];
  const rightLabels =
    right === null || !rightVisible
      ? null
      : right.ticks.map((t, k) => ({
          y: y(plotUnits(t, right, left)),
          label: rightTexts[k] ?? '',
          chip: false,
        }));
  const both = leftVisible && rightVisible;
  const first = (list: readonly SeriesFrame[]): string | null => {
    const s = list[0];
    return s === undefined ? null : a.colourOf(s);
  };
  const ex = (list: readonly SeriesFrame[], m: AxisModel, pinned: boolean): Exclusions =>
    axisExclusions(
      list.map((s) => ({ ts: s.timestamps, vs: s.values })),
      a.window,
      m,
      pinned,
    );
  const el = ex(leftSeries, left, a.pin !== null);
  const er = right === null ? { nonPositive: 0, outside: 0 } : ex(rightSeries, right, false);
  return {
    plot,
    y,
    yData,
    labels,
    domain,
    data: { min: left.min, max: left.max },
    labelW: lt.width,
    held: lt.held,
    left,
    right,
    rightLabels,
    leftVisible,
    leftTitle,
    rightTitle,
    rightLabelW,
    leftColour: both ? first(leftSeries) : null,
    rightColour: both ? first(rightSeries) : null,
    fixed: left.fixed || (right?.fixed ?? false),
    excluded: {
      nonPositive: el.nonPositive + er.nonPositive,
      outside: el.outside + er.outside,
    },
    sides,
  };
}

const scaledCache = new WeakMap<StackedFrame, Map<string, StackedFrame>>();

/**
 * `st` in the left axis's plot units (`plotUnits`): each series' values and bases on its side's
 * scale; `raw` stays in data units (the hover reads it). `st` itself for a linear left axis with
 * no series on the right. Cached per frame and domains.
 */
export function scaledFrame(st: StackedFrame, ax: LineAxes, spec: VisSpec): StackedFrame {
  const { left, right } = ax;
  const sides = st.series.map((s) => seriesSide(spec, s.key));
  if (left.scale.kind === 'linear' && right === null) return st;
  const key = `${JSON.stringify(left.scale)}|${String(left.lo)}|${String(left.hi)}|${
    right === null ? '' : `${JSON.stringify(right.scale)}|${String(right.lo)}|${String(right.hi)}`
  }|${sides.join(',')}`;
  let byKey = scaledCache.get(st);
  if (byKey === undefined) {
    byKey = new Map();
    scaledCache.set(st, byKey);
  }
  let out = byKey.get(key);
  if (out === undefined) {
    const axisOfK = (k: number): AxisModel =>
      sides[k] === 'right' && right !== null ? right : left;
    out = {
      series: st.series.map((s, k) => ({
        ...s,
        values: s.values.map((v) => plotUnits(v, axisOfK(k), left)),
      })),
      bases: st.bases.map((b, k) =>
        b === null ? null : b.map((v) => plotUnits(v, axisOfK(k), left)),
      ),
      raw: st.raw,
      percent: st.percent,
    };
    byKey.clear();
    byKey.set(key, out);
  }
  return out;
}

/** The threshold lines on the left axis in plot units (the `scheme` fill's rows). */
export function linesInPlotUnits(
  lines: readonly ThresholdLine[],
  ax: LineAxes,
): readonly ThresholdLine[] {
  if (ax.left.scale.kind === 'linear') return lines;
  return lines.map((l) => ({ ...l, value: toScale(l.value, ax.left.scale) }));
}

/**
 * The right axis's tick labels (left-aligned right of the plot), each axis's title turned −90°
 * along the plot, and, with two axes, nothing else: the left tick labels are `draw.ts`'s.
 */
export function drawAxisExtras(ctx: Ctx2D, plot: PlotRect, ax: LineAxes, textColour: string): void {
  ctx.font = AXIS_FONT;
  ctx.textBaseline = 'middle';
  const right = plot.x + plot.width;
  if (ax.rightLabels !== null) {
    ctx.fillStyle = ax.rightColour ?? textColour;
    ctx.textAlign = 'left';
    const x = right + size['chart-tick'] + space['1'];
    for (const l of ax.rightLabels) if (l.label !== '') ctx.fillText(l.label, x, l.y);
  }
  const mid = plot.y + plot.height / 2;
  const title = (text: string, x: number, colour: string): void => {
    if (text === '') return;
    ctx.save();
    ctx.fillStyle = colour;
    ctx.textAlign = 'center';
    ctx.translate(x, mid);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };
  title(ax.leftTitle, LABEL_HEIGHT / 2, ax.leftColour ?? textColour);
  title(
    ax.rightTitle,
    right + size['chart-tick'] + space['1'] + ax.rightLabelW + space['1'] + LABEL_HEIGHT / 2,
    ax.rightColour ?? textColour,
  );
}
