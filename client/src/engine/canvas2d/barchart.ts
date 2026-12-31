/**
 * The Canvas 2D bar chart (ADR-0028, plan #173 Part 2 §4.2): one bar per `categories` row in data
 * order, laid out by `barLayout`, with the value axis, the names (state glyph first), the value
 * labels outside the bars, the threshold lines with their glyphs, the baseline ghost and the
 * selection; and its overlay (ADR-0029): the keyboard focus mark and the brush band. Colours come
 * from `ThemeColours` only: the state colour of a row with a state, else
 * its own series colour (T22-004), as the shared bar fill (`barFill.ts`: a gentle gradient toward the
 * value end, a 1 px highlight on it and a 3 px value-end radius; flat under forced colours), no
 * pattern or shadow (T22-001). Names and values are in `BAR_FONT`; the bars grow from the baseline
 * and dim around the hovered bar by `LayerInput.barMotion`. The layer returns the
 * bands that `mark` and `pick` hit; the frame copies the data's coverage into the summary.
 */
import { radius, size, space } from '../../styles/tokens';
import { formatValue } from '../../i18n/format';
import { StateColours } from '../../theme/stateColours';
import type {
  BarchartSpec,
  CategoryRow,
  Coverage,
  FrameSummary,
  HoverRow,
  PlotRect,
  ThresholdLabelBox,
  ValueRange,
} from '../api';
import type { BarOverlay } from './barInput';
import { barLayout, labelText, type BarLayout } from './barLayout';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { fillBar, type ValueEnd } from './barFill';
import {
  AXIS_FONT,
  BAR_FONT,
  BAR_LABEL_HEIGHT,
  BAR_VALUE_BAND,
  EVENT_BAND,
  LABEL_HEIGHT,
} from './layout';
import { seriesColourIndex, type ThemeColours } from './palette';
import { drawFocusRing, matchedKeys } from './selection';
import { frameSummary } from './summary';
import { shortTexts } from './shortTexts';
import { fitText } from './text';
import { thresholdsOf } from './thresholdMark';
import { tickBase, tickY, valueFraction, valueTicks } from './valueTicks';

/** A drawn bar's band, for picking: the category interval [lo, hi) and the value end. */
export interface BarHit {
  readonly key: string;
  readonly index: number;
  /** Along the category axis (CSS px). */
  readonly lo: number;
  readonly hi: number;
  /** The bar's value end and band centre (`MarkEvent`). */
  readonly xCss: number;
  readonly yCss: number;
  readonly row: HoverRow;
}

/**
 * A bar gauge's rows scroll (ADR-0047): the frame's offset now (CSS px along the category axis) and
 * a call that scrolls band `index` into view; null for a bar chart (no scroll).
 */
export interface BarScroll {
  offset(): number;
  reveal(index: number): void;
}

/** The geometry a frame needs to scroll a horizontal bar gauge's rows and reveal one. */
export interface GaugePick {
  readonly pitch: number;
  /** The viewport's top and height (CSS px). */
  readonly top: number;
  readonly height: number;
  readonly maxScroll: number;
  /** The scroll this layer was drawn at (clamped to `maxScroll`). */
  readonly scroll: number;
}

/**
 * What `mark` and `pick` need from the last barchart layer, and from the last bar gauge layer
 * (ADR-0047: the same input, its bands in content coordinates under `scroll`).
 */
export interface BarPick {
  readonly kind: 'barchart';
  /** Always empty: a bar chart has no time axis, so the crosshair keys find nothing. */
  readonly ref: Float64Array;
  readonly horizontal: boolean;
  /** Where a pointer hits a band: the name band and the plot, across the category axis. */
  readonly area: PlotRect;
  /** The plot: the brush band spans it across the category axis (ADR-0029). */
  readonly plot: PlotRect;
  readonly bands: readonly BarHit[];
  /** A bar gauge's scroll; null: the bands are in view coordinates. */
  readonly scroll: BarScroll | null;
  /** A horizontal bar gauge's rows; null otherwise. */
  readonly gauge: GaugePick | null;
}

/** The scroll of `pick` now: 0 without one. */
export const offsetOf = (pick: BarPick): number => pick.scroll?.offset() ?? 0;

/** A band's value end and centre in view coordinates (the scroll applied). */
export function viewPoint(pick: BarPick, b: BarHit): { xCss: number; yCss: number } {
  const o = offsetOf(pick);
  return pick.horizontal ? { xCss: b.xCss, yCss: b.yCss - o } : { xCss: b.xCss - o, yCss: b.yCss };
}

/** The bar's share of its category step (about a 35 % gap between bars). */
const BAR_SHARE = 0.65;
/** The thickest bar (CSS px): many-row-few-bar charts stay compact. */
const BAR_MAX = 28;

/** The smallest gap between horizontal value-axis tick labels (CSS px). */
const H_TICK_GAP = 72;

const NO_REF = new Float64Array(0);

/** The value domain and its ticks: the manual range, else auto with 0 and the thresholds. */
function valueDomain(
  spec: BarchartSpec,
  rows: readonly CategoryRow[],
  plot: PlotRect,
): { domain: ValueRange; ticks: readonly number[] } {
  const horizontal = spec.orientation === 'horizontal';
  const length = horizontal ? plot.width : plot.height;
  const gap = horizontal ? H_TICK_GAP : LABEL_HEIGHT;
  const base = tickBase(spec.unit);
  const r = spec.valueRange;
  if (r !== undefined) {
    const tol = 1e-9 * (r.max - r.min);
    const ticks = valueTicks(r.min, r.max, length, gap, base).ticks.filter(
      (t) => t >= r.min - tol && t <= r.max + tol,
    );
    return { domain: r, ticks };
  }
  let lo = 0;
  let hi = 0;
  for (const row of rows) {
    if (!Number.isFinite(row.value)) continue;
    lo = Math.min(lo, row.value);
    hi = Math.max(hi, row.value);
  }
  for (const l of thresholdsOf(spec)) {
    if (!Number.isFinite(l.value)) continue;
    lo = Math.min(lo, l.value);
    hi = Math.max(hi, l.value);
  }
  const vt = valueTicks(lo, hi, length, gap, base);
  return { domain: { min: vt.min, max: vt.max }, ticks: vt.ticks };
}

/** The finite min and max of the drawn rows. */
function drawnStats(rows: readonly CategoryRow[]): { min: number | null; max: number | null } {
  let min = Infinity;
  let max = -Infinity;
  for (const r of rows) {
    if (!Number.isFinite(r.value)) continue;
    min = Math.min(min, r.value);
    max = Math.max(max, r.value);
  }
  return min === Infinity ? { min: null, max: null } : { min, max };
}

/** The grid hairlines and the tick labels of the value axis. */
function drawValueAxis(
  i: LayerInput,
  spec: BarchartSpec,
  plot: PlotRect,
  ticks: readonly number[],
  pos: (v: number) => number,
): void {
  const { ctx, colours } = i;
  ctx.font = AXIS_FONT;
  ctx.fillStyle = colours.grid;
  const horizontal = spec.orientation === 'horizontal';
  for (const t of ticks) {
    const at = Math.round(pos(t));
    if (horizontal) ctx.fillRect(at, plot.y, 1, plot.height);
    else ctx.fillRect(plot.x, at, plot.width, 1);
  }
  ctx.fillStyle = colours.axisText;
  if (horizontal) {
    const bottom = plot.y + plot.height;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const t of ticks) {
      ctx.fillRect(Math.round(pos(t)), bottom, 1, size['chart-tick']);
      ctx.fillText(formatValue(t, spec.unit), pos(t), bottom + size['chart-tick'] + space['1']);
    }
    return;
  }
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const x = plot.x - size['chart-tick'] - space['1'];
  const texts = shortTexts(ticks, spec.unit);
  for (const [k, t] of ticks.entries()) {
    const short = texts[k] ?? '';
    const text =
      ctx.measureText(short).width <= BAR_VALUE_BAND
        ? short
        : (fitText(ctx, short, BAR_VALUE_BAND) ?? '');
    if (text !== '') ctx.fillText(text, x, pos(t));
  }
}

/**
 * The threshold lines across the value axis, dashed in their state colour, and their glyphs in
 * the row above the plot (H) or the column right of it (V). Returns the glyph boxes, whose full
 * text the DOM shows (`clipped`).
 */
function drawBarThresholds(
  i: LayerInput,
  spec: BarchartSpec,
  plot: PlotRect,
  domain: ValueRange,
  pos: (v: number) => number,
): ThresholdLabelBox[] {
  const { ctx, colours } = i;
  const horizontal = spec.orientation === 'horizontal';
  const boxes: ThresholdLabelBox[] = [];
  for (const l of thresholdsOf(spec)) {
    if (!Number.isFinite(l.value) || l.value < domain.min || l.value > domain.max) continue;
    const at = Math.round(pos(l.value)) + 0.5;
    ctx.save();
    ctx.strokeStyle = colours.state[l.state];
    ctx.lineWidth = 1;
    ctx.setLineDash([size['chart-dash'], size['chart-dash-gap']]);
    ctx.beginPath();
    if (horizontal) {
      ctx.moveTo(at, plot.y);
      ctx.lineTo(at, plot.y + plot.height);
    } else {
      ctx.moveTo(plot.x, at);
      ctx.lineTo(plot.x + plot.width, at);
    }
    ctx.stroke();
    ctx.restore();
    const glyph = StateColours[l.state].glyph;
    ctx.font = AXIS_FONT;
    const w = ctx.measureText(glyph).width;
    const box: PlotRect = horizontal
      ? { x: at - w / 2, y: plot.y - EVENT_BAND, width: w, height: LABEL_HEIGHT }
      : {
          x: plot.x + plot.width + space['1'],
          y: at - LABEL_HEIGHT / 2,
          width: w,
          height: LABEL_HEIGHT,
        };
    ctx.fillStyle = colours.stateText[l.state];
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(glyph, box.x, box.y + LABEL_HEIGHT / 2);
    boxes.push({ box, text: `${glyph} ${l.label}`, clipped: true });
  }
  return boxes;
}

/** A row's name (and state glyph) in the name band; a lone glyph when the names are hidden. */
function drawName(
  i: LayerInput,
  spec: BarchartSpec,
  lay: BarLayout,
  plot: PlotRect,
  r: CategoryRow,
  label: string | null,
  centre: number,
): void {
  const { ctx, colours } = i;
  const glyph = r.state === null ? null : StateColours[r.state].glyph;
  const ink = r.state === null ? null : colours.stateText[r.state];
  ctx.textBaseline = 'middle';
  if (spec.orientation === 'horizontal') {
    if (label === null) {
      if (glyph === null || ink === null) return;
      ctx.fillStyle = ink;
      ctx.textAlign = 'center';
      ctx.fillText(glyph, lay.band / 2, centre);
      return;
    }
    const right = lay.band - space['1'];
    ctx.fillStyle = colours.axisText;
    ctx.textAlign = 'right';
    ctx.fillText(label, right, centre);
    if (glyph === null || ink === null) return;
    ctx.fillStyle = ink;
    ctx.textAlign = 'left';
    ctx.fillText(glyph, right - ctx.measureText(label).width - lay.glyphW, centre);
    return;
  }
  const top = plot.y + plot.height + lay.valueRooms[0];
  if (label === null) {
    if (glyph === null || ink === null) return;
    ctx.fillStyle = ink;
    ctx.textAlign = 'center';
    ctx.fillText(glyph, centre, top + lay.band / 2);
    return;
  }
  ctx.save();
  ctx.translate(centre, top + space['1']);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = colours.axisText;
  ctx.textAlign = 'right';
  ctx.fillText(label, 0, 0);
  if (glyph !== null && ink !== null) {
    ctx.fillStyle = ink;
    ctx.textAlign = 'left';
    ctx.fillText(glyph, -ctx.measureText(label).width - lay.glyphW, 0);
  }
  ctx.restore();
}

/** A row's value label past its bar end, outside the bar (`no data` for a non-finite value). */
function drawValueLabel(
  i: LayerInput,
  spec: BarchartSpec,
  r: CategoryRow,
  end: number,
  centre: number,
  text: string,
): void {
  const { ctx, colours } = i;
  const negative = r.value < 0;
  ctx.fillStyle = colours.text;
  if (spec.orientation === 'horizontal') {
    ctx.textBaseline = 'middle';
    ctx.textAlign = negative ? 'right' : 'left';
    ctx.fillText(text, negative ? end - space['1'] : end + space['1'], centre);
    return;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = negative ? 'top' : 'bottom';
  ctx.fillText(text, centre, negative ? end + space['1'] : end - space['1']);
}

export function drawBarchart(
  i: LayerInput,
  spec: BarchartSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  const { ctx, colours } = i;
  ctx.font = BAR_FONT;
  const lay = barLayout(spec, rows, i.cssW, i.cssH, (s) => ctx.measureText(s).width);
  const { plot } = lay;
  const horizontal = spec.orientation === 'horizontal';
  const { domain, ticks } = valueDomain(spec, rows, plot);
  const base = frameSummary(
    'barchart',
    i.window,
    plot,
    coverage.total,
    coverage.drawn,
    { ...drawnStats(rows), last: null },
    { min: domain.min, max: domain.max, manual: spec.valueRange !== undefined },
  );
  const flags: Pick<FrameSummary, 'namesHidden' | 'valuesHidden'> = {
    ...(lay.names === null ? { namesHidden: true } : {}),
    ...(spec.valueLabels ? {} : { valuesHidden: true }),
  };
  const area: PlotRect = horizontal
    ? { x: 0, y: plot.y, width: plot.x + plot.width, height: plot.height }
    : { x: plot.x, y: plot.y, width: plot.width, height: i.cssH - plot.y };
  const bands: BarHit[] = [];
  const ends: number[] = [];
  const across: number[] = [];
  const model = (summary: FrameSummary): LayerModel => ({
    summary: { ...summary, coverage, ...flags, bars: { along: horizontal, ends, across } },
    pick: {
      kind: 'barchart',
      ref: NO_REF,
      horizontal,
      area,
      plot,
      bands,
      scroll: null,
      gauge: null,
    },
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  });
  if (!(plot.width > 0) || !(plot.height > 0)) return model(base);
  const pos = (v: number): number =>
    horizontal
      ? plot.x + valueFraction(v, domain.min, domain.max) * plot.width
      : tickY(v, domain.min, domain.max, plot.y, plot.height);
  const clamp = (v: number): number => Math.min(domain.max, Math.max(domain.min, v));
  drawValueAxis(i, spec, plot, ticks, pos);
  const n = rows.length;
  const extent = horizontal ? plot.height : plot.width;
  const start = horizontal ? plot.y : plot.x;
  const step = n > 0 ? extent / n : 0;
  const thick = Math.max(1, Math.min(BAR_MAX, Math.round(BAR_SHARE * step)));
  const zero = pos(clamp(0));
  const grow = i.barMotion?.grow ?? 1;
  const plain = i.plain === true;
  // The baseline across the category axis at 0 (`chart-axis`), under the bars.
  ctx.fillStyle = colours.axis;
  if (horizontal) ctx.fillRect(Math.round(zero), plot.y, 1, plot.height);
  else ctx.fillRect(plot.x, Math.round(zero) - 1, plot.width, 1);
  const matched = matchedKeys(
    i.selection,
    rows.map((r) => r.key),
  );
  rows.forEach((r, k) => {
    const lo = start + k * step;
    const c0 = Math.round(lo + (step - thick) / 2);
    const finite = Number.isFinite(r.value);
    const end = finite ? pos(clamp(r.value)) : zero;
    const centre = c0 + thick / 2;
    const colourIndex = r.state === null ? seriesColourIndex(r) : null;
    bands.push({
      key: r.key,
      index: k,
      lo,
      hi: lo + step,
      xCss: horizontal ? end : centre,
      yCss: horizontal ? centre : end,
      row: { key: r.key, name: r.name, colourIndex, value: r.value },
    });
    // T25-006: with a relevant selection the others are dimmed; with none, alpha is untouched.
    // Off a selection, the bars other than the hovered one ease to `HOVER_DIM`.
    const hit = matched?.has(r.key) === true;
    const alpha = matched !== null ? (hit ? 1 : colours.dimmed) : (i.barMotion?.alpha(r.key) ?? 1);
    ctx.globalAlpha = alpha;
    const drawnEnd = zero + (end - zero) * grow;
    const rect = horizontal
      ? { x: Math.min(zero, drawnEnd), y: c0, w: Math.abs(drawnEnd - zero), h: thick }
      : { x: c0, y: Math.min(zero, drawnEnd), w: thick, h: Math.abs(zero - drawnEnd) };
    if (finite) {
      const colour =
        r.state === null ? (colours.series[colourIndex ?? 0] ?? '') : colours.state[r.state];
      const valueEnd: ValueEnd = horizontal
        ? r.value < 0
          ? 'left'
          : 'right'
        : r.value < 0
          ? 'bottom'
          : 'top';
      fillBar(ctx, rect, valueEnd, colour, radius.tag, plain);
      if (hit) drawFocusRing(ctx, colours, rect.x, rect.y, rect.w, rect.h);
    }
    // T25-006: a selection dims the names and labels too; the hover dims only the bars.
    ctx.globalAlpha = matched !== null ? alpha : 1;
    if (spec.ghost && r.baseline !== null && Number.isFinite(r.baseline)) {
      const b = pos(clamp(r.baseline));
      ctx.save();
      ctx.setLineDash([size['chart-dash'], size['chart-dash-gap']]);
      ctx.strokeStyle = colours.ghost;
      ctx.lineWidth = 1;
      if (horizontal) ctx.strokeRect(Math.min(zero, b), c0, Math.abs(b - zero), thick);
      else ctx.strokeRect(c0, Math.min(zero, b), thick, Math.abs(zero - b));
      ctx.restore();
    }
    ctx.font = BAR_FONT;
    // The value stands past the bar's end; a negative one on the other side of 0.
    const label = !spec.valueLabels || (finite && r.value < 0) ? 0 : space['1'];
    const text = labelText(r, spec, (s) => ctx.measureText(s).width, lay.labelRoom);
    const wide = spec.valueLabels ? ctx.measureText(text).width : 0;
    ends.push(
      horizontal
        ? Math.max(end, zero) + label + (label && wide)
        : Math.min(end, zero) - label - (label && BAR_LABEL_HEIGHT),
    );
    across.push(Math.max(thick, horizontal && spec.valueLabels ? BAR_LABEL_HEIGHT : wide));
    drawName(i, spec, lay, plot, r, lay.names?.[k] ?? null, centre);
    if (spec.valueLabels) {
      // The label rides the growing bar end and fades in with it.
      ctx.globalAlpha = alpha * grow;
      drawValueLabel(i, spec, r, finite ? drawnEnd : end, centre, text);
    }
    ctx.globalAlpha = 1;
  });
  const thresholdLabels = drawBarThresholds(i, spec, plot, domain, pos);
  return model({ ...base, thresholdLabels });
}

/** The band under `p` (inside the name band or the plot), or null. */
export function barAt(pick: BarPick, p: { x: number; y: number }): BarHit | null {
  const a = pick.area;
  if (!(p.x >= a.x && p.x < a.x + a.width && p.y >= a.y && p.y < a.y + a.height)) return null;
  const c = (pick.horizontal ? p.y : p.x) + offsetOf(pick);
  const g = pick.gauge;
  if (g !== null) {
    // Equal bands from `top` (a gauge holds up to 2 000): found by index, not by search.
    const b = pick.bands[Math.floor((c - g.top) / g.pitch)];
    return b !== undefined && c >= b.lo && c < b.hi ? b : null;
  }
  for (const b of pick.bands) if (c >= b.lo && c < b.hi) return b;
  return null;
}

/** The band at draw index `i`, or null (ADR-0029: the keyboard focus and the Shift brush). */
export function barByIndex(pick: BarPick, i: number): BarHit | null {
  return pick.bands[i] ?? null;
}

/**
 * The draw index of the band at `p` along the category axis, clamped to the drawn bands (the
 * pointer brush, ADR-0029); null when no band is drawn.
 */
export function bandIndexAt(pick: BarPick, p: { x: number; y: number }): number | null {
  const n = pick.bands.length;
  const first = pick.bands[0];
  const last = pick.bands[n - 1];
  if (first === undefined || last === undefined) return null;
  const c = (pick.horizontal ? p.y : p.x) + offsetOf(pick);
  if (c < first.lo) return 0;
  if (c >= last.hi) return n - 1;
  const g = pick.gauge;
  if (g !== null) return Math.min(n - 1, Math.max(0, Math.floor((c - g.top) / g.pitch)));
  const i = pick.bands.findIndex((b) => c >= b.lo && c < b.hi);
  return i < 0 ? n - 1 : i;
}

/**
 * The bar chart's overlay (ADR-0029), drawn on the visible canvas after the layer: the brushed
 * bands filled with `selection` across the plot, and a 2 px `focus` stroke around the keyboard
 * focus band, from the name band's left edge to the plot's right edge (H) or from the plot top to
 * the name band's bottom (V).
 */
export function drawBarOverlay(
  ctx: Ctx2D,
  pick: BarPick,
  colours: ThemeColours,
  o: BarOverlay,
): void {
  const { plot, area } = pick;
  // A bar gauge's bands scroll: drawn shifted and kept inside the rows' viewport (ADR-0047).
  const off = offsetOf(pick);
  const clipped = pick.scroll !== null;
  if (clipped) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(area.x, area.y, area.width, area.height);
    ctx.clip();
  }
  if (o.brush !== null) {
    const a = barByIndex(pick, o.brush.lo);
    const b = barByIndex(pick, o.brush.hi);
    if (a !== null && b !== null) {
      ctx.fillStyle = colours.selection;
      if (pick.horizontal) ctx.fillRect(plot.x, a.lo - off, plot.width, b.hi - a.lo);
      else ctx.fillRect(a.lo - off, plot.y, b.hi - a.lo, plot.height);
    }
  }
  const f = o.focus === null ? null : barByIndex(pick, o.focus);
  if (f !== null) {
    ctx.save();
    ctx.strokeStyle = colours.focus;
    ctx.lineWidth = 2;
    if (pick.horizontal) ctx.strokeRect(area.x, f.lo - off, area.width, f.hi - f.lo);
    else ctx.strokeRect(f.lo - off, area.y, f.hi - f.lo, area.height);
    ctx.restore();
  }
  if (clipped) ctx.restore();
}
