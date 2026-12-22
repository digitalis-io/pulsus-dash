/**
 * The Canvas 2D histogram (ADR-0045; T21-013 to T21-015, T21 §4.6): the interim drawing behind the
 * `ChartFrame` seam, with the marks the engine port (I-F2, #209) draws in M1, M3 and M8. Bars over
 * the value bins from the pure transforms (`vis/transforms/histogram.ts`): stacked segments in the
 * shared bar fill (T22-001) with the group's pattern, or overlaid groups at a 12 % fill under a
 * 1.5 px step outline in the group's dash; a count axis on the left, nice-rounded, with value
 * guides; the edge labels (`binLabels`, thinned to fit, the last always kept); a baseline; the
 * value brush band (`spec.xRange`, the `selection` token) behind the bars; and, with a CDF or
 * ECDF, a right 0–100 % axis (ticks at 25 %) and the curves (stack: the panel's in `text`;
 * overlay: one per group in its colour and dash), at most one vertex per CSS px and exact at the
 * column edges. A selection that matches dims every bar and redraws the selected counts at full
 * strength under a 2 px `focus` step outline per group (T21-015). Bins at least 6 px wide keep a
 * 1 px gap. Forced colours draw flat full fills (`plain`).
 *
 * Outliers stand out (ADR-0045): a bar with values is never thinner than 2 px (grown upward), and
 * the bins of an isolated tail (`outlierBins`) carry a small caret above their bars in `text`.
 *
 * The overlay pass draws the pointer's segment outline, the keyboard focus outline (2 px `focus`)
 * and a brush in progress.
 */
import { formatValue, type Unit } from '../../i18n/format';
import { size, space } from '../../styles/tokens';
import {
  binLabels,
  binLayout,
  cdf,
  ecdfAt,
  hitTestBin,
  summaryFacts,
  type BinLayout,
} from '../../vis/transforms/histogram';
import type { HistogramFrame, HistogramSpec, PlotRect, XRange } from '../api';
import { fillBar } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import type { PatternTiles } from './patternTiles';
import { AXIS_FONT, BOTTOM, LABEL_HEIGHT } from './layout';
import { withAlpha, type ThemeColours } from './palette';
import { frameSummary } from './summary';
import { valueTicks } from './valueTicks';

/** What hover, click, brush and the overlay need from the last histogram layer. */
export interface HistPick {
  readonly kind: 'histogram';
  /** Always empty: a histogram has no time axis, so the crosshair keys find nothing. */
  readonly ref: Float64Array;
  readonly frame: HistogramFrame;
  readonly spec: HistogramSpec;
  readonly plot: PlotRect;
  /** The bars in plot-relative CSS px over the bar area (its baseline the plot's). */
  readonly layout: BinLayout;
  /** The canvas y of the bar area's top: canvas y = `top` + layout y. */
  readonly top: number;
}

/** What the layer needs beyond `LayerInput`: the pattern tiles and the selection's counts. */
export interface HistogramDraw {
  /** Null draws no patterns. */
  readonly tiles: PatternTiles | null;
  /** The selection's counts (groups × k, `selectedCounts`); null = nothing dims. */
  readonly selected: Float64Array | null;
}

/** A bar with values is at least this tall (CSS px): a lone value stays visible. */
const MIN_BAR_PX = 2;
/** An isolated run of bins holding at most this share of the values is a tail (`outlierBins`). */
const TAIL_SHARE = 0.05;
/** The outlier caret: its width and height, and its gap above the bar (CSS px). */
const CARET_W = 6;
const CARET_H = 4;
const CARET_GAP = 3;

/** The share of the overlay's unpatterned fill (T21-014); a stack takes the shared bar fill. */
const OVERLAY_FILL = 0.12;
/** The top corners of a stack, on bins wide enough to show them (CSS px). */
const TOP_RADIUS = 2;
/** Bins at least this wide keep a 1 px gap. */
const GAP_FROM_PX = 6;
/** The overlay outline and the curves (CSS px). */
const OUTLINE_PX = 1.5;
/** The focus outlines (CSS px). */
const FOCUS_PX = 2;
/** The least gap between two edge labels (CSS px). */
const LABEL_GAP = space['2'];
const NO_REF = new Float64Array(0);
const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percentunit' };
const RIGHT_TICKS = [0, 0.25, 0.5, 0.75, 1];
const NO_DRAW: HistogramDraw = { tiles: null, selected: null };

/** A group's colour: its series token, or `category-other` for `other (n)`. */
export function groupColour(c: ThemeColours, colourIndex: number): string {
  return colourIndex < 0 ? c.categoryOther : (c.series[colourIndex] ?? c.categoryOther);
}

/** The largest stack (or overlay) count of a bin; 1 when every bin is empty. */
function countMax(f: HistogramFrame, mode: 'stack' | 'overlay'): number {
  const k = f.edges.length - 1;
  let max = 0;
  for (let i = 0; i < k; i++) {
    let sum = 0;
    for (let g = 0; g < f.groups.length; g++) {
      const c = f.counts[g * k + i] ?? 0;
      sum += c;
      if (mode === 'overlay') max = Math.max(max, c);
    }
    if (mode === 'stack') max = Math.max(max, sum);
  }
  return max > 0 ? max : 1;
}

/**
 * The bins of the isolated tails: maximal runs of bins with values, apart from the run holding the
 * most values (the body, the first on a tie), that hold at most 5 % of the drawable values. An
 * empty bin separates every run, so only values cut off from the body count; ascending.
 */
export function outlierBins(f: HistogramFrame): number[] {
  const k = f.edges.length - 1;
  const totals = new Float64Array(k);
  for (let g = 0; g < f.groups.length; g++) {
    for (let b = 0; b < k; b++) totals[b] = (totals[b] ?? 0) + (f.counts[g * k + b] ?? 0);
  }
  const runs: { from: number; to: number; total: number }[] = [];
  for (let b = 0; b < k; b++) {
    if ((totals[b] ?? 0) <= 0) continue;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.to === b - 1) {
      last.to = b;
      last.total += totals[b] ?? 0;
    } else runs.push({ from: b, to: b, total: totals[b] ?? 0 });
  }
  if (runs.length < 2) return [];
  let body = 0;
  runs.forEach((r, j) => {
    if (r.total > (runs[body]?.total ?? 0)) body = j;
  });
  const limit = TAIL_SHARE * f.coverage.drawable;
  const out: number[] = [];
  runs.forEach((r, j) => {
    if (j === body || r.total > limit) return;
    for (let b = r.from; b <= r.to; b++) out.push(b);
  });
  return out;
}

/** The value at plot px `px` (the inverse of `edgePx` within bin `b`). */
function valueAtPx(
  f: HistogramFrame,
  l: BinLayout,
  scale: 'linear' | 'log',
  b: number,
  px: number,
): number {
  const p0 = l.edgePx[b] ?? 0;
  const p1 = l.edgePx[b + 1] ?? p0;
  const q = p1 > p0 ? Math.min(1, Math.max(0, (px - p0) / (p1 - p0))) : 1;
  const e0 = f.edges[b] ?? NaN;
  const e1 = f.edges[b + 1] ?? NaN;
  if (q >= 1) return e1;
  if (q <= 0) return e0;
  return scale === 'log'
    ? 10 ** (Math.log10(e0) * (1 - q) + Math.log10(e1) * q)
    : e0 + (e1 - e0) * q;
}

interface Label {
  /** The edge's own place: its tick. */
  readonly tick: number;
  /** The text's centre: the tick's, moved in where the text would cross a canvas edge. */
  readonly at: number;
  readonly text: string;
  readonly w: number;
}

/** The labels left to right without overlap, the last edge always kept. */
function thinLabels(
  ctx: Ctx2D,
  labels: readonly string[],
  xs: readonly number[],
  right: number,
): Label[] {
  const all = labels.map((text, i) => {
    const tick = xs[i] ?? 0;
    const w = ctx.measureText(text).width;
    return { tick, at: Math.max(w / 2, Math.min(right - w / 2, tick)), text, w };
  });
  const last = all[all.length - 1];
  const fits = (a: Label, b: Label): boolean => b.at - b.w / 2 >= a.at + a.w / 2 + LABEL_GAP;
  const out: Label[] = [];
  for (const l of all.slice(0, -1)) {
    const prev = out[out.length - 1];
    if (prev === undefined || fits(prev, l)) out.push(l);
  }
  if (last !== undefined) {
    for (let prev = out[out.length - 1]; prev !== undefined && !fits(prev, last);) {
      out.pop();
      prev = out[out.length - 1];
    }
    out.push(last);
  }
  return out;
}

/** The group's pattern tile over a filled rectangle (none for `solid`). */
function patterned(
  i: LayerInput,
  tiles: PatternTiles | null,
  pattern: string,
  r: readonly [number, number, number, number],
): void {
  if (tiles === null || pattern === 'solid') return;
  const p = tiles.get(i.ctx, pattern, i.colours.patternInk, i.dpr ?? 1);
  if (p === null) return;
  i.ctx.fillStyle = p;
  i.ctx.fillRect(r[0], r[1], r[2], r[3]);
}

/** One group's step outline over its bars (`tops`: canvas y per bin, NaN = no bar). */
function stepOutline(
  ctx: Ctx2D,
  xs: (b: number) => readonly [number, number],
  tops: readonly number[],
  base: number,
): void {
  ctx.beginPath();
  let open = false;
  tops.forEach((y, b) => {
    const [x0, x1] = xs(b);
    if (!Number.isFinite(y)) {
      open = false;
      return;
    }
    if (!open) ctx.moveTo(x0, base);
    ctx.lineTo(x0, y);
    ctx.lineTo(x1, y);
    open = true;
    const next = tops[b + 1];
    if (next === undefined || !Number.isFinite(next)) ctx.lineTo(x1, base);
  });
  ctx.stroke();
}

/** Σ counts of the groups drawn below `g` in bin `b` (stack order). */
function stackBelow(f: HistogramFrame, counts: Float64Array, g: number, b: number): number {
  const k = f.edges.length - 1;
  let s = 0;
  for (let j = 0; j < g; j++) s += counts[j * k + b] ?? 0;
  return s;
}

/** The band of `r` in plot px over whole bins (raw edges), or null when it matches no edges. */
function bandPx(
  f: HistogramFrame,
  l: BinLayout,
  r: XRange,
): { readonly x0: number; readonly x1: number } | null {
  const i0 = f.edges.indexOf(r.from);
  const i1 = f.edges.indexOf(r.to);
  if (i0 < 0 || i1 <= i0) return null;
  return { x0: l.edgePx[i0] ?? 0, x1: l.edgePx[i1] ?? 0 };
}

export function drawHistogram(
  i: LayerInput,
  spec: HistogramSpec,
  d: HistogramDraw = NO_DRAW,
): LayerModel {
  const f = i.data.kind === 'histogram' ? i.data.histogram : null;
  const { ctx, colours: c } = i;
  ctx.font = AXIS_FONT;
  const cumulative = spec.cumulative !== 'none';
  const height = Math.max(0, i.cssH - space['2'] - BOTTOM);
  const mode = spec.groupMode;
  const max = f === null ? 1 : countMax(f, mode);
  const ticks = valueTicks(0, max, height, LABEL_HEIGHT, 1000);
  const tickText = ticks.ticks.map((v) => formatValue(v, NONE));
  const labelW = Math.max(0, ...tickText.map((s) => ctx.measureText(s).width));
  const rightW = cumulative ? ctx.measureText(formatValue(1, PERCENT)).width + space['2'] : 0;
  const x = Math.ceil(labelW) + space['2'] + size['chart-tick'];
  const plot: PlotRect = {
    x,
    y: space['2'],
    width: Math.max(0, i.cssW - x - space['2'] - rightW),
    height,
  };
  const axisMax = Math.max(ticks.max, max);
  const yOf = (v: number): number => plot.y + plot.height - (v / axisMax) * plot.height;
  // Value guides and the count labels.
  ctx.fillStyle = c.grid;
  for (const v of ticks.ticks) ctx.fillRect(plot.x, Math.round(yOf(v)), plot.width, 1);
  ctx.fillStyle = c.axisText;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ticks.ticks.forEach((v, n) => {
    ctx.fillText(tickText[n] ?? '', plot.x - size['chart-tick'] - space['1'], yOf(v));
  });
  if (f === null || plot.width <= 0 || plot.height <= 0) {
    return model(i, spec, plot, f, null, axisMax, [], null, false);
  }
  const area = plot.height * (max / axisMax);
  const layout = binLayout(f, spec.scale, mode, plot.width, area);
  const top = plot.y + plot.height - area;
  const base = plot.y + plot.height;
  const k = f.edges.length - 1;
  const xs = (b: number): readonly [number, number] => {
    const x0 = plot.x + (layout.edgePx[b] ?? 0);
    let x1 = plot.x + (layout.edgePx[b + 1] ?? 0);
    if (x1 - x0 >= GAP_FROM_PX) x1 -= 1;
    return [x0, x1];
  };
  // The value brush's band, behind the bars.
  const band = spec.xRange ?? null;
  const shownBand = band === null ? null : bandPx(f, layout, band);
  if (shownBand !== null) {
    ctx.fillStyle = c.selection;
    ctx.fillRect(plot.x + shownBand.x0, plot.y, shownBand.x1 - shownBand.x0, plot.height);
  }
  const plain = i.plain === true;
  const yAt = (n: number): number => base - (n / max) * area;
  const bars = (counts: Float64Array, alpha: number, outline: boolean): void => {
    f.groups.forEach((grp, g) => {
      const colour = groupColour(c, grp.colourIndex);
      const tops: number[] = [];
      for (let b = 0; b < k; b++) {
        const n = counts[g * k + b] ?? 0;
        if (n <= 0) {
          tops.push(NaN);
          continue;
        }
        const below = mode === 'stack' ? stackBelow(f, counts, g, b) : 0;
        const [x0, x1] = xs(b);
        const yBot = yAt(below);
        const yTop = Math.min(yAt(below + n), yBot - MIN_BAR_PX);
        tops.push(yTop);
        ctx.globalAlpha = alpha;
        if (mode === 'stack') {
          // The shared bar fill: a stack shades as one bar, its top segment with the round corners.
          const total = stackBelow(f, counts, f.groups.length, b);
          const top = below + n >= total;
          const rect = { x: x0, y: yTop, w: x1 - x0, h: yBot - yTop };
          const r = top && x1 - x0 >= GAP_FROM_PX ? TOP_RADIUS : 0;
          fillBar(ctx, rect, 'top', colour, r, plain, top, { end: yAt(total), base });
          patterned(i, d.tiles, grp.pattern, [x0, yTop, x1 - x0, yBot - yTop]);
        } else {
          ctx.fillStyle = plain ? colour : withAlpha(colour, OVERLAY_FILL);
          ctx.fillRect(x0, yTop, x1 - x0, yBot - yTop);
        }
        ctx.globalAlpha = 1;
      }
      if (mode === 'overlay') {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = colour;
        ctx.lineWidth = OUTLINE_PX;
        ctx.setLineDash([...grp.dash]);
        stepOutline(ctx, xs, tops, base);
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
      if (outline) {
        ctx.strokeStyle = c.focus;
        ctx.lineWidth = FOCUS_PX;
        stepOutline(ctx, xs, tops, base);
      }
    });
  };
  const dim = d.selected !== null;
  bars(f.counts, dim ? c.dimmed : 1, false);
  if (d.selected !== null) bars(d.selected, 1, true);
  // The baseline.
  ctx.fillStyle = c.axis;
  ctx.fillRect(plot.x, Math.round(base), plot.width, 1);
  // The edge labels and their ticks.
  const labels = binLabels(f.edges, spec.unit);
  const edgeXs = f.collapsed
    ? [plot.x + plot.width / 2]
    : Array.from(layout.edgePx, (p) => plot.x + p);
  const shown = thinLabels(ctx, labels, edgeXs, i.cssW - space['2']);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const l of shown) {
    ctx.fillStyle = c.axis;
    ctx.fillRect(Math.round(l.tick), base, 1, size['chart-tick']);
    ctx.fillStyle = c.axisText;
    ctx.fillText(l.text, l.at, base + size['chart-tick'] + space['1']);
  }
  // The isolated tails' carets, above each bin's tallest bar.
  const outliers = outlierBins(f);
  ctx.fillStyle = c.text;
  for (const b of outliers) {
    const [x0, x1] = xs(b);
    let tall = 0;
    for (let g = 0; g < f.groups.length; g++) {
      const n = f.counts[g * k + b] ?? 0;
      tall = mode === 'stack' ? tall + n : Math.max(tall, n);
    }
    const yTip = Math.min(yAt(tall), base - MIN_BAR_PX) - CARET_GAP;
    const cx = (x0 + x1) / 2;
    ctx.beginPath();
    ctx.moveTo(cx - CARET_W / 2, yTip - CARET_H);
    ctx.lineTo(cx + CARET_W / 2, yTip - CARET_H);
    ctx.lineTo(cx, yTip);
    ctx.closePath();
    ctx.fill();
  }
  if (cumulative) drawCurves(i, spec, f, layout, plot);
  const pick: HistPick = { kind: 'histogram', ref: NO_REF, frame: f, spec, plot, layout, top };
  const texts = shown.map((l) => l.text);
  const drawn = shownBand === null ? null : band;
  return model(i, spec, plot, f, pick, axisMax, texts, drawn, dim, outliers);
}

/** The right 0–100 % axis and the CDF or ECDF curves (T21-014). */
function drawCurves(
  i: LayerInput,
  spec: HistogramSpec,
  f: HistogramFrame,
  l: BinLayout,
  plot: PlotRect,
): void {
  const { ctx, colours: c } = i;
  const y = (q: number): number => plot.y + plot.height - q * plot.height;
  ctx.fillStyle = c.axisText;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const q of RIGHT_TICKS) {
    ctx.fillText(formatValue(q, PERCENT), plot.x + plot.width + space['1'], y(q));
  }
  const k = f.edges.length - 1;
  const curve = (
    colour: string,
    dash: readonly number[],
    at: (b: number, px: number) => number,
  ) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = OUTLINE_PX;
    ctx.setLineDash([...dash]);
    ctx.beginPath();
    ctx.moveTo(plot.x, y(at(-1, 0)));
    for (let b = 0; b < k; b++) {
      const p0 = l.edgePx[b] ?? 0;
      const p1 = l.edgePx[b + 1] ?? p0;
      for (let px = Math.floor(p0) + 1; px < p1; px++) ctx.lineTo(plot.x + px, y(at(b, px)));
      ctx.lineTo(plot.x + p1, y(at(b, p1)));
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };
  const groups = spec.groupMode === 'stack' ? [null] : f.groups.map((_, g) => g);
  const all = f.sourceGroups.map((_, s) => s);
  for (const g of groups) {
    const grp = g === null ? undefined : f.groups[g];
    const colour = grp === undefined ? c.text : groupColour(c, grp.colourIndex);
    const dash = grp?.dash ?? [];
    if (spec.cumulative === 'cdf') {
      const v = cdf(f, g);
      // Linear between the column edges, so exact at each of them.
      curve(colour, dash, (b, px) => {
        if (b < 0) return 0;
        const p0 = l.edgePx[b] ?? 0;
        const p1 = l.edgePx[b + 1] ?? p0;
        const prev = b === 0 ? 0 : (v[b - 1] ?? 0);
        const q = p1 > p0 ? (px - p0) / (p1 - p0) : 1;
        return prev + ((v[b] ?? 0) - prev) * q;
      });
    } else {
      const members = grp === undefined ? all : grp.members;
      curve(colour, dash, (b, px) =>
        b < 0 ? 0 : ecdfAt(f, members, valueAtPx(f, l, spec.scale, b, px)),
      );
    }
  }
}

function model(
  i: LayerInput,
  spec: HistogramSpec,
  plot: PlotRect,
  f: HistogramFrame | null,
  pick: HistPick | null,
  axisMax: number,
  labels: readonly string[],
  xRange: XRange | null,
  dimmed: boolean,
  outliers: readonly number[] = [],
): LayerModel {
  let min: number | null = null;
  let max: number | null = null;
  const values = f?.sorted.values;
  if (values !== undefined && values.length > 0) {
    // Each source group is ascending: its first and last values bound it.
    const offs = f?.sorted.offsets ?? new Uint32Array(0);
    for (let s = 0; s + 1 < offs.length; s++) {
      const lo = offs[s] ?? 0;
      const hi = offs[s + 1] ?? lo;
      if (hi <= lo) continue;
      const a = values[lo] ?? NaN;
      const b = values[hi - 1] ?? NaN;
      min = min === null ? a : Math.min(min, a);
      max = max === null ? b : Math.max(max, b);
    }
  }
  const groups = f?.groups.length ?? 0;
  const axis = { min: 0, max: axisMax, manual: false };
  const stats = { min, max, last: null };
  const base = frameSummary('histogram', i.window, plot, groups, groups, stats, axis);
  const facts =
    f === null || f.coverage.drawable === 0
      ? {}
      : { facts: summaryFacts(spec.title, f, spec.unit) };
  return {
    summary: {
      ...base,
      histogram: {
        bins: f === null ? 0 : f.edges.length - 1,
        groups,
        labels,
        cumulative: spec.cumulative !== 'none',
        xRange,
        dimmed,
        outliers,
      },
      ...facts,
    },
    pick,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}

/** The segment under canvas point `p`, or null (T21-015 hit regions). */
export function histHit(
  pick: HistPick,
  p: { readonly x: number; readonly y: number },
): { readonly index: number; readonly group: number } | null {
  return hitTestBin(pick.frame, pick.layout, p.x - pick.plot.x, p.y - pick.top);
}

/** The canvas rectangle of segment (b, g); null when it holds nothing. */
export function segmentRect(pick: HistPick, b: number, g: number): PlotRect | null {
  const k = pick.frame.edges.length - 1;
  const l = pick.layout;
  if ((pick.frame.counts[g * k + b] ?? 0) <= 0) return null;
  const x0 = pick.plot.x + (l.edgePx[b] ?? 0);
  const x1 = pick.plot.x + (l.edgePx[b + 1] ?? 0);
  const y0 = pick.top + (l.top[g * k + b] ?? 0);
  const y1 = pick.top + (l.bottom[g * k + b] ?? 0);
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

/** The bin column over the whole plot height (an empty bin's focus, a brush). */
export function columnRect(pick: HistPick, b: number): PlotRect {
  const l = pick.layout;
  const x0 = pick.plot.x + (l.edgePx[b] ?? 0);
  const x1 = pick.plot.x + (l.edgePx[b + 1] ?? 0);
  return { x: x0, y: pick.plot.y, width: Math.max(1, x1 - x0), height: pick.plot.height };
}

/** What the overlay draws: the pointer's segment, the keyboard focus and a brush in progress. */
export interface HistOverlay {
  readonly hover: { readonly index: number; readonly group: number } | null;
  readonly focus: { readonly index: number; readonly group: number } | null;
  /** Bins first…last of a drag or a Shift extension; null = none. */
  readonly brush: { readonly first: number; readonly last: number } | null;
}

export function drawHistOverlay(ctx: Ctx2D, pick: HistPick, c: ThemeColours, o: HistOverlay): void {
  if (o.brush !== null) {
    const a = columnRect(pick, o.brush.first);
    const b = columnRect(pick, o.brush.last);
    ctx.fillStyle = c.brush;
    ctx.fillRect(a.x, a.y, b.x + b.width - a.x, a.height);
  }
  const h = o.hover;
  const same =
    h !== null && o.focus !== null && h.index === o.focus.index && h.group === o.focus.group;
  if (h !== null && !same) {
    const r = segmentRect(pick, h.index, h.group);
    if (r !== null) {
      ctx.strokeStyle = c.text;
      ctx.lineWidth = 1;
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.width - 1), Math.max(0, r.height - 1));
    }
  }
  if (o.focus !== null) {
    const r = segmentRect(pick, o.focus.index, o.focus.group) ?? columnRect(pick, o.focus.index);
    ctx.strokeStyle = c.focus;
    ctx.lineWidth = FOCUS_PX;
    ctx.strokeRect(r.x + 1, r.y + 1, Math.max(0, r.width - 2), Math.max(0, r.height - 2));
  }
}
