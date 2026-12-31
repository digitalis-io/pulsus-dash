/**
 * A line's value axes on Canvas 2D (T27-006; #408 on #69 Part 1's per-group axes): the engine's
 * `dash_scene::build` and `dash_scene::axes`, rule for rule, so both renderers draw one model
 * (`layer.json`'s `line-log` and `line-two-axes`).
 *
 * The series split into the left and the right group: a series is on the right when a right axis
 * is specified and its `seriesStyle` says `right`. With every shown series on the right, the one
 * axis is drawn on the right (the primary axis on the right). Each group is drawn on its own axis:
 * a plain axis spec (linear, no limits, the unit's digits, `auto`; `isPlain`) keeps today's axis
 * (the primary's `valueAxis`, the second's ticks over its series' [min(0, lo), hi]); any other is a
 * `vis/axes.ts` model over its group's data (log, symlog, soft limits widen, hard limits fix and
 * clip, decimals, `hidden`: no tick band). The thresholds are on the primary axis.
 *
 * The primary axis's band is today's (measured, at least the minimum band, or held); the second's
 * is its labels' width plus `chart-tick` and `space.1`, at the plot's right, its labels in its
 * first series' colour. An axis's label (title) is drawn level above its tick labels in a band of
 * one label line and `space.1` above the plot: the left one at the frame's left edge, the right one
 * right-aligned at the plot's right edge, clear of the frame's corner controls (in the right axis's
 * colour).
 *
 * Canvas 2D draws every mark through the primary axis's y mapping: the second group's values are
 * projected from its own axis's [lo, hi] onto the primary's (`scaledFrame`), which puts each sample
 * on the same pixel as the engine's second Line item on the second axis.
 *
 * A line spec without a modelled axis, a label, or a series on a specified right axis keeps
 * `draw.ts`'s value axis unchanged (`lineAxes` returns null).
 */
import { space, size } from '../../styles/tokens';
import { tickTexts } from '../../i18n/format';
import {
  axisExclusions,
  resolveAxis,
  toScale,
  type AxisModel,
  type Exclusions,
} from '../../vis/axes';
import { barFloor } from '../../vis/drawStyle';
import { fillEnd } from './fill';
import { hasOwnStyles, seriesSide, type StackedFrame } from '../../vis/style';
import type { SeriesFrame } from '../../data/frames';
import type {
  AxisScale,
  AxisSpec,
  PlotRect,
  ThresholdLine,
  TimeWindow,
  Unit,
  ValueRange,
  VisSpec,
} from '../api';
import type { Ctx2D } from './ctx';
import { AXIS_FONT, LABEL_HEIGHT, layoutPlot, MIN_PLOT_WIDTH } from './layout';
import { lineStats, lowerBound } from './summary';
import { tickBase, tickY, valueTicks } from './valueTicks';

const LINEAR: AxisScale = { kind: 'linear' };

/** Whether `a` is today's linear auto axis with the unit's digits (#69 Part 1's picture). */
export function isPlain(a: AxisSpec): boolean {
  return (
    (a.scale ?? LINEAR).kind === 'linear' &&
    (a.softMin ?? null) === null &&
    (a.softMax ?? null) === null &&
    (a.min ?? null) === null &&
    (a.max ?? null) === null &&
    (a.decimals ?? null) === null &&
    (a.placement ?? 'auto') === 'auto'
  );
}

/** Whether `a` draws its tick band (absent or `auto`). */
const visible = (a: AxisSpec | null): boolean => a?.placement !== 'hidden';

/** The label of `a` when it is drawn: visible and not empty; else ''. */
const titleOf = (a: AxisSpec | null): string =>
  a !== null && a.placement !== 'hidden' ? (a.label ?? '') : '';

/** The spec's axis of `side` (the first one), or null. */
export function axisOf(spec: VisSpec, side: 'left' | 'right'): AxisSpec | null {
  return spec.kind === 'line' ? (spec.axes?.find((a) => a.side === side) ?? null) : null;
}

/**
 * Whether a line spec may draw through `lineAxes` (its value domain is not tweened): a modelled or
 * labelled axis, or a series bound to a specified right axis.
 */
export function usesAxes(spec: VisSpec): boolean {
  if (spec.kind !== 'line') return false;
  if ((spec.axes ?? []).some((a) => !isPlain(a) || titleOf(a) !== '')) return true;
  return (
    axisOf(spec, 'right') !== null &&
    Object.values(spec.seriesStyle ?? {}).some((s) => s.axis === 'right')
  );
}

/** One tick label. */
export interface TickLabel {
  readonly y: number;
  readonly label: string;
  readonly chip: boolean;
}

/** An axis's label as drawn: at the frame's left edge or the plot's right edge. */
export interface AxisTitle {
  readonly text: string;
  readonly right: boolean;
  readonly colour: string | null;
}

/** The primary axis's tick texts: `draw.ts`'s held or measured texts (`decimals` when measured). */
export type LeftTexts = (
  ticks: readonly number[],
  decimals: number | null,
) => { texts: { text: string; chip: boolean }[]; width: number; held: boolean };

/** A group's axis in its scale units. */
export interface GroupScale {
  readonly scale: AxisScale;
  readonly lo: number;
  readonly hi: number;
}

/** A line's laid-out axes. */
export interface LineAxes {
  readonly plot: PlotRect;
  /** The y of a value in the primary axis's scale units. */
  readonly y: (u: number) => number;
  /** The y of a primary-axis data value (the thresholds). */
  readonly yData: (v: number) => number;
  /** The gridlines and the left tick labels (no text when the primary axis is on the right). */
  readonly labels: TickLabel[];
  /** The primary axis's domain in its scale units (the marks). */
  readonly domain: ValueRange;
  /** The primary axis's domain in data units (the summary, the pin, the camera). */
  readonly data: ValueRange;
  readonly labelW: number;
  readonly held: boolean;
  /** The primary axis's scale. */
  readonly scale: AxisScale;
  /** The tick labels right of the plot (the second axis's, or the primary's on the right). */
  readonly rightLabels: readonly TickLabel[] | null;
  readonly rightColour: string | null;
  readonly titles: readonly AxisTitle[];
  /** A hard limit fixes an axis: the marks are clipped to the plot. */
  readonly fixed: boolean;
  readonly excluded: Exclusions;
  /** Per drawn series: its group (0: primary, 1: second). */
  readonly groups: readonly (0 | 1)[];
  /** Each group's axis in its scale units (null: no second group). */
  readonly scales: readonly [GroupScale, GroupScale | null];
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

/** `e` widened to every finite threshold value (> 0 on log). */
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

/** `e` up to 0 when it lies below (T27-005). */
const underZero = (e: ValueRange): ValueRange => (e.max < 0 ? { min: e.min, max: 0 } : e);

/** What `lineAxes` reads. */
export interface LineAxesInput {
  readonly spec: VisSpec;
  readonly cssW: number;
  readonly cssH: number;
  readonly eventBand: number;
  /** A line's alert lanes' band under the plot (#526 part B, `laneBandOf`). */
  readonly laneBand: number;
  readonly pin: ValueRange | null;
  readonly fit: TimeWindow | undefined;
  readonly window: TimeWindow;
  /** The left axis's unit (`axisUnitOf`), and the right axis's (ADR-0071, #421). */
  readonly unit: Unit;
  readonly rightUnit: Unit;
  /** Whether one of these series is negated (T27-005): a linear auto domain keeps 0 at its top. */
  readonly negates: (series: readonly SeriesFrame[]) => boolean;
  /** Today's auto extent of `series` (thresholds and the negated top included). */
  readonly extentOf: (series: readonly SeriesFrame[]) => ValueRange;
  readonly thresholds: readonly ThresholdLine[];
  readonly colourOf: (s: SeriesFrame) => string;
  readonly measure: (labels: readonly string[]) => number;
  readonly leftTexts: LeftTexts;
}

/** Today's ticks and domain of a plain primary axis (`draw.ts` `valueAxis`): auto or the pin. */
function plainTicks(
  a: LineAxesInput,
  series: readonly SeriesFrame[],
  height: number,
  unit: Unit,
): { ticks: readonly number[]; domain: ValueRange } {
  const base = tickBase(unit);
  const r = a.pin;
  if (r !== null) {
    const tol = 1e-9 * (r.max - r.min);
    const ticks = valueTicks(r.min, r.max, height, LABEL_HEIGHT, base).ticks.filter(
      (t) => t >= r.min - tol && t <= r.max + tol,
    );
    return { ticks, domain: r };
  }
  const e = a.extentOf(series);
  const vt = valueTicks(Math.min(0, e.min), e.max, height, LABEL_HEIGHT, base);
  return { ticks: vt.ticks, domain: { min: vt.min, max: vt.max } };
}

const NONE: Exclusions = { nonPositive: 0, outside: 0 };

/**
 * The axes of the drawn series `st` (data units), laid out (see the module comment); null when the
 * spec draws today's single axis.
 */
export function lineAxes(a: LineAxesInput, st: StackedFrame): LineAxes | null {
  const { spec } = a;
  const sides = st.series.map((s) => seriesSide(spec, s.key));
  const leftSeries = st.series.filter((_, k) => sides[k] === 'left');
  const rightSeries = st.series.filter((_, k) => sides[k] === 'right');
  const split = leftSeries.length > 0 && rightSeries.length > 0;
  const primaryRight = rightSeries.length > 0 && leftSeries.length === 0;
  const primarySeries = primaryRight ? rightSeries : leftSeries;
  const primarySpec = axisOf(spec, primaryRight ? 'right' : 'left');
  const secondSpec = split ? axisOf(spec, 'right') : null;
  const primaryTitle = titleOf(primarySpec);
  const secondTitle = titleOf(secondSpec);
  const modelled = primarySpec !== null && !isPlain(primarySpec);
  if (!split && !primaryRight && !modelled && primaryTitle === '') return null;
  const titled = primaryTitle !== '' || secondTitle !== '';
  const topBand = a.eventBand + (titled ? LABEL_HEIGHT + space['1'] : 0);
  // Each axis in its own unit (ADR-0071, #421): the primary one's, the right one's.
  const unit = primaryRight ? a.rightUnit : a.unit;
  const base = tickBase(unit);
  const height = layoutPlot('line', a.cssW, a.cssH, 0, topBand, a.laneBand).height;
  const shown = visible(primarySpec);

  // The primary axis: its model (data ticks and their scale positions) or today's ticks.
  let model: AxisModel | null = null;
  if (modelled) {
    const e = extents(primarySeries, a.fit);
    const all = withLines(e.all, a.thresholds, false);
    const linear = (primarySpec.scale ?? LINEAR).kind === 'linear';
    model = resolveAxis({
      spec: primarySpec,
      pin: a.pin,
      extent: all !== null && linear && a.negates(primarySeries) ? underZero(all) : all,
      positive: withLines(e.positive, a.thresholds, true),
      height,
      labelHeight: LABEL_HEIGHT,
      base,
    });
  }
  const plain = model === null ? plainTicks(a, primarySeries, height, unit) : null;
  const ticks = model?.ticks ?? plain?.ticks ?? [];
  const at = model?.at ?? ticks;
  const decimals = primarySpec?.decimals ?? null;
  const scale = model?.scale ?? LINEAR;
  const domain =
    model === null ? (plain?.domain ?? { min: 0, max: 1 }) : { min: model.lo, max: model.hi };
  // The texts and the band: on the left today's (held or measured); on the right the full texts,
  // the band their width (the engine's `axis_to_right`).
  let texts: { text: string; chip: boolean }[] = [];
  let labelW = 0;
  let held = false;
  let rightTake = 0;
  if (shown && primaryRight) {
    texts = tickTexts(ticks, unit, decimals).map((text) => ({ text, chip: false }));
    labelW = a.measure(texts.map((t) => t.text));
    rightTake = labelW + size['chart-tick'] + space['1'];
  } else if (shown) {
    const lt = a.leftTexts(ticks, decimals);
    texts = lt.texts;
    labelW = lt.width;
    held = lt.held;
  }
  const leftW = primaryRight || !shown ? 0 : labelW;
  const plot0 = layoutPlot('line', a.cssW, a.cssH, leftW, topBand, a.laneBand);
  // A band of labels on the right that leaves no plot isn't taken either (`MIN_PLOT_WIDTH`).
  if (rightTake > 0 && plot0.width - rightTake < MIN_PLOT_WIDTH) {
    texts = texts.map((x) => ({ ...x, text: '' }));
    labelW = 0;
    rightTake = 0;
  }
  let plot: PlotRect = { ...plot0, width: plot0.width - rightTake };

  // The second axis: its own ticks over its group's data; the plot gives up its band.
  let second: GroupScale | null = null;
  let secondLabels: TickLabel[] | null = null;
  let secondModel: AxisModel | null = null;
  if (split) {
    // The second axis hangs from 0 only when its own series are styled one by one (#565): without
    // an own style it is today's.
    const hangs = hasOwnStyles(spec) && a.negates(rightSeries);
    let sTicks: readonly number[];
    let sAt: readonly number[];
    if (secondSpec !== null && !isPlain(secondSpec)) {
      const e = extents(rightSeries, a.fit);
      secondModel = resolveAxis({
        spec: secondSpec,
        pin: null,
        extent:
          e.all !== null && hangs && (secondSpec.scale ?? LINEAR).kind === 'linear'
            ? underZero(e.all)
            : e.all,
        positive: e.positive,
        height: plot.height,
        labelHeight: LABEL_HEIGHT,
        base: tickBase(a.rightUnit),
      });
      second = { scale: secondModel.scale, lo: secondModel.lo, hi: secondModel.hi };
      sTicks = secondModel.ticks;
      sAt = secondModel.at;
    } else {
      const stats = lineStats(rightSeries, a.fit);
      const vt = valueTicks(
        Math.min(stats.min ?? 0, 0),
        hangs ? Math.max(stats.max ?? 0, 0) : (stats.max ?? 0),
        plot.height,
        LABEL_HEIGHT,
        tickBase(a.rightUnit),
      );
      second = { scale: LINEAR, lo: vt.min, hi: vt.max };
      sTicks = vt.ticks;
      sAt = vt.ticks;
    }
    if (visible(secondSpec)) {
      const sd = secondSpec?.decimals ?? null;
      const sTexts = tickTexts(sTicks, a.rightUnit, sd);
      const beside = plot.width - a.measure(sTexts) - size['chart-tick'] - space['1'];
      const fits = beside >= MIN_PLOT_WIDTH;
      if (fits) plot = { ...plot, width: beside };
      const g = second;
      const p = plot;
      secondLabels = sAt.map((u, k) => ({
        y: tickY(u, g.lo, g.hi, p.y, p.height),
        label: fits ? (sTexts[k] ?? '') : '',
        chip: false,
      }));
    }
  }

  const drawn = plot;
  const y = (u: number): number => tickY(u, domain.min, domain.max, drawn.y, drawn.height);
  const yData = (v: number): number => y(toScale(v, scale));
  const placed = shown
    ? at.map((u, k) => ({
        y: y(u),
        label: texts[k]?.text ?? '',
        chip: texts[k]?.chip ?? false,
      }))
    : [];
  // On the right the primary's texts move there; its gridlines stay.
  const labels = primaryRight ? placed.map((l) => ({ ...l, label: '', chip: false })) : placed;
  const rightLabels = primaryRight ? (shown ? placed : null) : secondLabels;
  const firstColour = (list: readonly SeriesFrame[]): string | null => {
    const s = list[0];
    return s === undefined ? null : a.colourOf(s);
  };
  const rightColour = firstColour(rightSeries);
  const titles: AxisTitle[] = [];
  if (primaryTitle !== '') {
    titles.push({
      text: primaryTitle,
      right: primaryRight,
      colour: primaryRight ? rightColour : null,
    });
  }
  if (secondTitle !== '') titles.push({ text: secondTitle, right: true, colour: rightColour });

  const ex = (list: readonly SeriesFrame[], m: AxisModel, pinned: boolean): Exclusions =>
    axisExclusions(
      list.map((s) => ({ ts: s.timestamps, vs: s.values })),
      a.window,
      m,
      pinned,
    );
  const ep = model === null ? NONE : ex(primarySeries, model, a.pin !== null);
  const es = secondModel === null ? NONE : ex(rightSeries, secondModel, false);
  return {
    plot,
    y,
    yData,
    labels,
    domain,
    data: model === null ? domain : { min: model.min, max: model.max },
    labelW,
    held,
    scale,
    rightLabels,
    rightColour,
    titles,
    fixed: (model?.fixed ?? false) || (secondModel?.fixed ?? false),
    excluded: {
      nonPositive: ep.nonPositive + es.nonPositive,
      outside: ep.outside + es.outside,
    },
    groups: sides.map((s) => (split && s === 'right' ? 1 : 0)),
    scales: [{ scale, lo: domain.min, hi: domain.max }, second],
  };
}

/** A value of `g`'s axis, in its scale units, projected on to the primary axis `p`'s. */
const onPrimary = (p: GroupScale, g: GroupScale, u: number): number =>
  p.lo + ((u - g.lo) * (p.hi - p.lo)) / (g.hi - g.lo);

/** Where the second axis's bars stand (T27-001: its own 0, or its minimum), in the primary's units. */
export function secondFloor(ax: LineAxes): number | undefined {
  const [p, s] = ax.scales;
  return s === null ? undefined : onPrimary(p, s, barFloor({ min: s.lo, max: s.hi }));
}

/** Where the unstacked fills of the primary or the second axis end (`fillEnd`), in the primary's units. */
export function fillEndOf(ax: LineAxes | undefined, domain: ValueRange, first: boolean): number {
  if (ax === undefined) return fillEnd(domain, true);
  const [p, s] = ax.scales;
  if (first || s === null) return fillEnd(domain, p.scale.kind === 'linear');
  const range = { min: s.lo, max: s.hi };
  const end = fillEnd(range, s.scale.kind === 'linear');
  return end === s.lo ? domain.min : onPrimary(p, s, end);
}

const scaledCache = new WeakMap<StackedFrame, Map<string, StackedFrame>>();

/**
 * `st` as drawn through the primary axis's y mapping: the primary group's values (and bases) in
 * its scale units; the second group's in its own axis's scale units, projected from that axis's
 * [lo, hi] onto the primary's (the same pixels as the engine's second Line item). `raw` stays in
 * data units (the hover reads it). `st` itself when nothing moves. Cached per frame and axes.
 */
export function scaledFrame(st: StackedFrame, ax: LineAxes): StackedFrame {
  const [p, s] = ax.scales;
  if (p.scale.kind === 'linear' && s === null) return st;
  const key = `${JSON.stringify(ax.scales)}|${ax.groups.join(',')}`;
  let byKey = scaledCache.get(st);
  if (byKey === undefined) {
    byKey = new Map();
    scaledCache.set(st, byKey);
  }
  let out = byKey.get(key);
  if (out === undefined) {
    const own = (v: number): number => toScale(v, p.scale);
    const other = s === null ? own : (v: number): number => onPrimary(p, s, toScale(v, s.scale));
    const mapOf = (k: number): ((v: number) => number) => (ax.groups[k] === 1 ? other : own);
    // A log axis has no 0: the first pile of a stack stands on the axis's floor (T27-004, #883). The
    // second axis's floor is the primary's: both are the plot's bottom.
    const baseOf = (k: number): ((v: number) => number) => {
      const map = mapOf(k);
      const log = (ax.groups[k] === 1 && s !== null ? s : p).scale.kind === 'log';
      return log ? (v) => (v <= 0 ? p.lo : map(v)) : map;
    };
    out = {
      series: st.series.map((sf, k) => ({ ...sf, values: sf.values.map(mapOf(k)) })),
      bases: st.bases.map((b, k) => (b === null ? null : b.map(baseOf(k)))),
      raw: st.raw,
      percent: st.percent,
    };
    byKey.clear();
    byKey.set(key, out);
  }
  return out;
}

/** The threshold lines on the primary axis in its scale units (the `scheme` fill's rows). */
export function linesInScale(
  lines: readonly ThresholdLine[],
  ax: LineAxes,
): readonly ThresholdLine[] {
  if (ax.scale.kind === 'linear') return lines;
  return lines.map((l) => ({ ...l, value: toScale(l.value, ax.scale) }));
}

/**
 * The tick labels right of the plot (left-aligned, in the right axis's colour) and the axes'
 * labels level above the plot; the left tick labels are `draw.ts`'s.
 */
export function drawAxisExtras(ctx: Ctx2D, plot: PlotRect, ax: LineAxes, textColour: string): void {
  ctx.font = AXIS_FONT;
  ctx.textBaseline = 'middle';
  if (ax.rightLabels !== null) {
    ctx.fillStyle = ax.rightColour ?? textColour;
    ctx.textAlign = 'left';
    const x = plot.x + plot.width + size['chart-tick'] + space['1'];
    for (const l of ax.rightLabels) if (l.label !== '') ctx.fillText(l.label, x, l.y);
  }
  const y = plot.y - space['1'] - LABEL_HEIGHT / 2;
  for (const t of ax.titles) {
    ctx.fillStyle = t.colour ?? textColour;
    ctx.textAlign = t.right ? 'right' : 'left';
    ctx.fillText(t.text, t.right ? plot.x + plot.width : space['2'], y);
  }
}
