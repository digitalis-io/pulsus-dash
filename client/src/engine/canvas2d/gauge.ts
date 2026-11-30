/**
 * The gauge and the bullet on Canvas 2D (ADR-0057, T22-032, T22-033, T22-023): the tiles of a
 * `stats` frame, laid out by `gaugeTileRects` (shared with the DOM tile buttons), on the interim
 * engine until #69 gives the GPU engine an arc mark (M5) and its bar, text and glyph marks.
 *
 * **Gauge.** A 240° arc open at the bottom: the track in `surface-2`, the value arc from min to the
 * value in its state colour (the series colour without thresholds), with `bands` a 4 px ring
 * outside (each threshold band in its state colour at 35 %, the value's band at 100 %, OK bands in
 * the raised surface), the value in the centre with its glyph when non-OK, the name under it in a
 * grid, min and max at the ends in `text-muted`, and with a baseline run a 2 px dashed tick at b
 * and the delta under the value. Below 64 × 64 px a tile keeps its value and glyph only.
 *
 * **Bullet.** A bar on the shared scale: the ranges at full thickness (18 %, the value's 30 %, OK in
 * `surface-2`), the measure one third thick through the shared bar fill (its sheen), the target a
 * 2 px line two thirds thick in `text`, the baseline a dashed tick; the name left (under, vertical),
 * the value right with its glyph and `vs target` under it, the arrow in the state colour when the
 * miss is on the bad side. A single bullet has a 5-tick value axis.
 *
 * Grid tiles of a gauge sit on `surface-2` cards as the stat's. A selection dims the tiles it does
 * not hold and rings the ones it does (T25-006). Colours come only from `StateEncoding` (T02-004).
 */
import { font, radius } from '../../styles/tokens';
import type { FrameData, StatTile } from '../../data/frames';
import { formatValue } from '../../i18n/format';
import { StateEncoding } from '../../theme/stateEncoding';
import { statDelta } from '../../vis/statDelta';
import type { BulletSpec, FrameSummary, GaugeSpec, PlotRect } from '../api';
import { fillBar } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import {
  arcGeometry,
  bandAlpha,
  bandAt,
  gaugeTileRects,
  GAUGE_START,
  GAUGE_SWEEP,
  RING_GAP,
  RING_WIDTH,
  SMALL_LINE,
  TILE_PAD,
  valueAngle,
  type ArcGeometry,
} from './gaugeTiles';
import { BAR_FONT, layoutPlot } from './layout';
import { withAlpha } from './palette';
import { seriesColourIndex } from './seriesColour';
import { drawFocusRing, matchedKeys } from './selection';
import { frameSummary } from './summary';
import { fitText } from './text';

/** The smallest value font. */
const MIN_VALUE_PX = font.size.sm;
/** The value's share of the arc's inner diameter (T22-032). */
const VALUE_SHARE = 0.6;
/** A bullet bar is at most this thick (CSS px). */
const MAX_BAR = 28;
/** The ticks of a single bullet's value axis (T22-033). */
const AXIS_TICKS = 5;
/** The dashed baseline tick's pattern. */
const DASH = [3, 2] as const;

const valueFont = (px: number): string =>
  `${String(font.weight.semibold)} ${String(px)}px ${font.family.ui}`;

type NonOk = 'watch' | 'degraded' | 'failing';
const nonOk = (s: StatTile['state']): s is NonOk =>
  s === 'watch' || s === 'degraded' || s === 'failing';

/** The colour of a tile's value mark: its state's, or its series colour without one. */
function markColour(i: LayerInput, x: StatTile): string {
  if (x.state !== null && x.state !== 'unknown') return i.colours.state[x.state];
  return i.colours.series[seriesColourIndex(x)] ?? i.colours.text;
}

/** A rounded rectangle's path (quarter arcs: `Ctx2D` has no `roundRect`). */
function roundRect(ctx: Ctx2D, r: PlotRect, rad: number): void {
  const k = Math.max(0, Math.min(rad, r.width / 2, r.height / 2));
  const { x, y, width: w, height: h } = r;
  ctx.beginPath();
  ctx.moveTo(x + k, y);
  ctx.lineTo(x + w - k, y);
  ctx.arc(x + w - k, y + k, k, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - k);
  ctx.arc(x + w - k, y + h - k, k, 0, Math.PI / 2);
  ctx.lineTo(x + k, y + h);
  ctx.arc(x + k, y + h - k, k, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + k);
  ctx.arc(x + k, y + k, k, Math.PI, (3 * Math.PI) / 2);
  ctx.closePath();
}

/** Small text (`BAR_FONT`) in `colour`, fitted to `room`, aligned `align`; nothing when none fits. */
function small(
  ctx: Ctx2D,
  text: string,
  x: number,
  y: number,
  room: number,
  colour: string,
  align: CanvasTextAlign,
): number {
  ctx.font = BAR_FONT;
  ctx.fillStyle = colour;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  const fitted = ctx.measureText(text).width <= room ? text : fitText(ctx, text, room);
  if (fitted === null) return 0;
  ctx.fillText(fitted, x, y);
  return ctx.measureText(fitted).width;
}

/** The value with its glyph, centred at (x, y) in a font fitted to `room` (at most `maxPx`). */
function valueText(
  i: LayerInput,
  x: StatTile,
  unit: GaugeSpec['unit'],
  cx: number,
  cy: number,
  room: number,
  maxPx: number,
): number {
  const { ctx } = i;
  const main = Number.isFinite(x.value) ? formatValue(x.value, unit) : '–';
  const glyph = nonOk(x.state) ? StateEncoding[x.state].glyph : null;
  let px = Math.max(MIN_VALUE_PX, Math.floor(maxPx));
  ctx.font = valueFont(px);
  const wide = ctx.measureText(glyph === null ? main : `${glyph} ${main}`).width;
  if (wide > room && wide > 0) px = Math.max(MIN_VALUE_PX, Math.floor((px * room) / wide));
  ctx.font = valueFont(px);
  ctx.textBaseline = 'middle';
  const gw = glyph === null ? 0 : ctx.measureText(`${glyph} `).width;
  const mw = ctx.measureText(main).width;
  let at = cx - (gw + mw) / 2;
  ctx.textAlign = 'left';
  if (glyph !== null && nonOk(x.state)) {
    ctx.fillStyle = i.colours.stateText[x.state];
    ctx.fillText(glyph, at, cy);
    at += gw;
  }
  ctx.fillStyle = i.colours.text;
  ctx.fillText(main, at, cy);
  return px;
}

/** An arc stroke from `a0` to `a1` on radius `r` around the arc's centre. */
function strokeArc(
  ctx: Ctx2D,
  g: ArcGeometry,
  r: number,
  a0: number,
  a1: number,
  colour: string,
  width: number,
): void {
  if (!(a1 > a0)) return;
  ctx.beginPath();
  ctx.arc(g.cx, g.cy, r, a0, a1);
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.stroke();
}

/** The baseline's dashed tick (T22-012): 2 px, `text-muted`, from `inner` to `outer` along `angle`. */
function ghostTick(i: LayerInput, x0: number, y0: number, x1: number, y1: number): void {
  const { ctx } = i;
  ctx.save();
  ctx.setLineDash([...DASH]);
  ctx.strokeStyle = i.colours.ghost;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.restore();
}

const baselineOf = (d: FrameData) => (d.kind === 'stats' ? d.coverage.baseline : null);

/** One gauge tile in `r`. */
function gaugeTile(i: LayerInput, spec: GaugeSpec, x: StatTile, r: PlotRect, grid: boolean): void {
  const { ctx } = i;
  if (grid) {
    roundRect(ctx, r, radius.xs);
    ctx.fillStyle = i.colours.chip;
    ctx.fill();
  }
  const ring = spec.bands && spec.ranges.length > 0;
  const g = arcGeometry(r, { named: grid, ring });
  const d =
    spec.baselineOffset === undefined || x.baseline === null
      ? null
      : statDelta(x.value, x.baseline, baselineOf(i.data)).text;
  if (g === null) {
    // The small-tile rule (T22-032): the value and glyph, the name under them in a grid.
    const cy = r.y + r.height / 2 - (grid ? SMALL_LINE / 2 : 0);
    const px = valueText(i, x, spec.unit, r.x + r.width / 2, cy, r.width - 2, r.height * 0.5);
    if (grid) {
      const room = r.width - 2;
      small(
        ctx,
        x.name,
        r.x + r.width / 2,
        cy + px / 2 + SMALL_LINE / 2,
        room,
        i.colours.axisText,
        'center',
      );
    }
    return;
  }
  const end = GAUGE_START + GAUGE_SWEEP;
  ctx.save();
  ctx.lineCap = 'butt';
  strokeArc(ctx, g, g.radius, GAUGE_START, end, i.colours.chip, g.stroke);
  const at = valueAngle(g, spec.scale, x.value);
  if (Number.isFinite(x.value))
    strokeArc(ctx, g, g.radius, GAUGE_START, at, markColour(i, x), g.stroke);
  if (ring) {
    const rr = g.radius + g.stroke / 2 + RING_GAP + RING_WIDTH / 2;
    const held = bandAt(spec.ranges, x.value);
    spec.ranges.forEach((b, k) => {
      const a0 = valueAngle(g, spec.scale, b.from);
      const a1 = valueAngle(g, spec.scale, b.to);
      const a = bandAlpha('gauge', b, k === held);
      const colour =
        b.state === 'ok'
          ? i.colours.raised
          : a === 1
            ? i.colours.state[b.state]
            : withAlpha(i.colours.state[b.state], a);
      strokeArc(ctx, g, rr, a0, a1, colour, RING_WIDTH);
    });
  }
  if (d !== null && x.baseline !== null && Number.isFinite(x.baseline)) {
    const a = valueAngle(g, spec.scale, x.baseline);
    const r0 = g.radius - g.stroke / 2 - 2;
    const r1 = g.radius + g.stroke / 2 + 2;
    ghostTick(
      i,
      g.cx + r0 * Math.cos(a),
      g.cy + r0 * Math.sin(a),
      g.cx + r1 * Math.cos(a),
      g.cy + r1 * Math.sin(a),
    );
  }
  ctx.restore();
  // The value in the centre, fitted to 60 % of the inner diameter; the name and delta under it.
  const inner = 2 * (g.radius - g.stroke / 2);
  const px = valueText(
    i,
    x,
    spec.unit,
    g.cx,
    g.cy,
    inner * VALUE_SHARE,
    Math.min(font.size.display, inner * 0.3),
  );
  let y = g.cy + (px * font.lineHeight.tight) / 2 + SMALL_LINE / 2;
  // The name and delta fit the arc's opening: its chord between the ends (√3 × the radius).
  const room = Math.min(r.width - 2 * TILE_PAD, Math.sqrt(3) * g.radius);
  if (grid && x.name !== '') {
    small(ctx, x.name, g.cx, y, room, i.colours.axisText, 'center');
    y += SMALL_LINE;
  }
  if (d !== null && y + SMALL_LINE / 2 < g.cy + g.radius * 0.5) {
    small(ctx, d, g.cx, y, room, i.colours.axisText, 'center');
  }
  // Min and max at the arc's ends.
  const endY = g.cy + g.radius * Math.sin(GAUGE_START) + g.stroke / 2 + SMALL_LINE / 2 + 1;
  const half = Math.max(0, r.width / 2 - TILE_PAD);
  const dx = g.radius * Math.cos(GAUGE_START);
  small(
    ctx,
    formatValue(spec.scale.min, spec.unit),
    g.cx + dx,
    endY,
    half,
    i.colours.axisText,
    'center',
  );
  small(
    ctx,
    formatValue(spec.scale.max, spec.unit),
    g.cx - dx,
    endY,
    half,
    i.colours.axisText,
    'center',
  );
}

/** A position along a bullet's bar: `v` on the scale, clamped into [lo, hi] CSS px. */
function along(spec: BulletSpec, v: number, lo: number, hi: number): number {
  const span = spec.scale.max - spec.scale.min;
  const t = span > 0 ? (v - spec.scale.min) / span : 0;
  return lo + Math.min(1, Math.max(0, t)) * (hi - lo);
}

/** One bullet tile in `r`; `single` draws the 5-tick value axis. */
/** A horizontal bullet's name and value columns: the widest of the frame's tiles, so bars align. */
interface BulletColumns {
  readonly name: number;
  readonly right: number;
}

/** The widths of `x`'s name and of its value (with its glyph) or `vs target`, whichever is wider. */
function bulletWidths(i: LayerInput, spec: BulletSpec, x: StatTile, named: boolean): BulletColumns {
  const { ctx } = i;
  const main = Number.isFinite(x.value) ? formatValue(x.value, spec.unit) : '–';
  const glyph = nonOk(x.state) ? StateEncoding[x.state].glyph : null;
  const vs = vsText(spec, x);
  ctx.font = valueFont(font.size.md);
  const valueW = ctx.measureText(glyph === null ? main : `${glyph} ${main}`).width;
  ctx.font = BAR_FONT;
  const vsW = vs === null ? 0 : ctx.measureText(vs.text).width;
  const name = named && x.name !== '' ? ctx.measureText(x.name).width + TILE_PAD : 0;
  return { name, right: Math.max(valueW, vsW) + TILE_PAD };
}

function bulletTile(
  i: LayerInput,
  spec: BulletSpec,
  x: StatTile,
  r: PlotRect,
  single: boolean,
  named: boolean,
  cols: BulletColumns,
): void {
  const { ctx } = i;
  const horizontal = spec.orientation === 'horizontal';
  const pad = TILE_PAD;
  const main = Number.isFinite(x.value) ? formatValue(x.value, spec.unit) : '–';
  const glyph = nonOk(x.state) ? StateEncoding[x.state].glyph : null;
  const vs = vsText(spec, x);
  ctx.font = BAR_FONT;
  const axisH = single ? SMALL_LINE + 4 : 0;
  let bar: PlotRect;
  if (horizontal) {
    const nameW = named && x.name !== '' ? Math.min(r.width * 0.3, cols.name) : 0;
    const rightW = Math.min(r.width * 0.4, cols.right);
    const lo = r.x + pad + (named ? Math.min(r.width * 0.3, cols.name) : 0);
    const hi = r.x + r.width - pad - rightW;
    const thick = Math.max(4, Math.min(MAX_BAR, r.height - 2 * pad - axisH));
    const top = r.y + (r.height - axisH - thick) / 2;
    bar = { x: lo, y: top, width: Math.max(0, hi - lo), height: thick };
    if (nameW > 0)
      small(ctx, x.name, r.x + pad, top + thick / 2, nameW - pad, i.colours.axisText, 'left');
    const vx = r.x + r.width - pad;
    const both = vs !== null && r.height - 2 * pad >= 2 * SMALL_LINE;
    const vy = both ? top + thick / 2 - SMALL_LINE / 2 : top + thick / 2;
    drawValueRight(i, x, main, glyph, vx, vy);
    if (both) drawVs(i, vs, vx, vy + SMALL_LINE, 'right');
  } else {
    const thick = Math.max(4, Math.min(MAX_BAR, r.width - 2 * pad - (single ? 40 : 0)));
    const topH = SMALL_LINE * (vs === null ? 1 : 2) + 4;
    const nameH = named && x.name !== '' ? SMALL_LINE : 0;
    const lo = r.y + pad + topH;
    const hi = r.y + r.height - pad - nameH;
    const left = r.x + (r.width - thick) / 2;
    bar = { x: left, y: lo, width: thick, height: Math.max(0, hi - lo) };
    ctx.font = valueFont(font.size.md);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const vy = r.y + pad + SMALL_LINE / 2;
    drawValueCentre(i, x, main, glyph, r.x + r.width / 2, vy);
    if (vs !== null) drawVs(i, vs, r.x + r.width / 2, vy + SMALL_LINE, 'center');
    if (nameH > 0)
      small(
        ctx,
        x.name,
        r.x + r.width / 2,
        hi + SMALL_LINE / 2,
        r.width - 2,
        i.colours.axisText,
        'center',
      );
  }
  if (!(bar.width > 0 && bar.height > 0)) return;
  const lo = horizontal ? bar.x : bar.y + bar.height;
  const hi = horizontal ? bar.x + bar.width : bar.y;
  const pos = (v: number): number => along(spec, v, lo, hi);
  // The ranges, full thickness.
  const ranges =
    spec.ranges.length === 0
      ? [{ from: spec.scale.min, to: spec.scale.max, state: 'ok' as const }]
      : spec.ranges;
  const held = bandAt(spec.ranges, x.value);
  ranges.forEach((b, k) => {
    const a = pos(b.from);
    const z = pos(b.to);
    ctx.fillStyle =
      b.state === 'ok'
        ? i.colours.chip
        : withAlpha(i.colours.state[b.state], bandAlpha('bullet', b, k === held));
    if (horizontal) ctx.fillRect(a, bar.y, z - a, bar.height);
    else ctx.fillRect(bar.x, z, bar.width, a - z);
  });
  // The measure: a third thick, centred, through the shared bar fill.
  if (Number.isFinite(x.value)) {
    const base = pos(Math.max(spec.scale.min, Math.min(0, spec.scale.max)));
    const tip = pos(x.value);
    const third = bar.height / 3;
    if (horizontal) {
      const x0 = Math.min(base, tip);
      fillBar(
        ctx,
        { x: x0, y: bar.y + third, w: Math.abs(tip - base), h: third },
        tip >= base ? 'right' : 'left',
        markColour(i, x),
        2,
        i.plain === true,
      );
    } else {
      const thirdW = bar.width / 3;
      const y0 = Math.min(base, tip);
      fillBar(
        ctx,
        { x: bar.x + thirdW, y: y0, w: thirdW, h: Math.abs(tip - base) },
        tip <= base ? 'top' : 'bottom',
        markColour(i, x),
        2,
        i.plain === true,
      );
    }
  }
  // The baseline ghost: a dashed tick across the full thickness.
  if (spec.baselineOffset !== undefined && x.baseline !== null && Number.isFinite(x.baseline)) {
    const b = pos(x.baseline);
    if (horizontal) ghostTick(i, b, bar.y, b, bar.y + bar.height);
    else ghostTick(i, bar.x, b, bar.x + bar.width, b);
  }
  // The target: a 2 px line, two thirds thick, in the text colour.
  if (spec.target !== null && Number.isFinite(spec.target)) {
    const t = pos(spec.target);
    ctx.fillStyle = i.colours.text;
    if (horizontal) ctx.fillRect(t - 1, bar.y + bar.height / 6, 2, (bar.height * 2) / 3);
    else ctx.fillRect(bar.x + bar.width / 6, t - 1, (bar.width * 2) / 3, 2);
  }
  if (single) drawAxis(i, spec, bar, horizontal, pos);
}

/** A bullet's `vs target` text and its arrow's colour (`vsTarget`'s rule, ADR-0057). */
function vsText(spec: BulletSpec, x: StatTile): { text: string; arrowState: NonOk | null } | null {
  const t = spec.target;
  if (t === null || t === 0 || !Number.isFinite(t) || !Number.isFinite(x.value)) return null;
  const d = ((x.value - t) / Math.abs(t)) * 100;
  const arrow = d > 0 ? '▲' : d < 0 ? '▼' : '=';
  const bad = spec.direction === 'below' ? x.value < t : x.value > t;
  const arrowState = bad && spec.thresholds !== undefined && nonOk(x.state) ? x.state : null;
  return { text: `${arrow} ${formatValue(Math.abs(d), { kind: 'none' })} % vs target`, arrowState };
}

/** `vs target` at (x, y): the arrow in its state colour when on the bad side, the rest muted. */
function drawVs(
  i: LayerInput,
  vs: { text: string; arrowState: NonOk | null },
  x: number,
  y: number,
  align: 'right' | 'center',
): void {
  const { ctx } = i;
  ctx.font = BAR_FONT;
  ctx.textBaseline = 'middle';
  if (vs.arrowState === null) {
    ctx.textAlign = align;
    ctx.fillStyle = i.colours.axisText;
    ctx.fillText(vs.text, x, y);
    return;
  }
  const arrow = vs.text.slice(0, 1);
  const rest = vs.text.slice(2);
  const aw = ctx.measureText(`${arrow} `).width;
  const rw = ctx.measureText(rest).width;
  const start = align === 'right' ? x - aw - rw : x - (aw + rw) / 2;
  ctx.textAlign = 'left';
  ctx.fillStyle = i.colours.stateText[vs.arrowState];
  ctx.fillText(arrow, start, y);
  ctx.fillStyle = i.colours.axisText;
  ctx.fillText(rest, start + aw, y);
}

/** The value right-aligned at x, its glyph before it in the state colour. */
function drawValueRight(
  i: LayerInput,
  x: StatTile,
  main: string,
  glyph: string | null,
  at: number,
  y: number,
): void {
  const { ctx } = i;
  ctx.font = valueFont(font.size.md);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = i.colours.text;
  ctx.fillText(main, at, y);
  if (glyph !== null && nonOk(x.state)) {
    const w = ctx.measureText(main).width + ctx.measureText(' ').width;
    ctx.fillStyle = i.colours.stateText[x.state];
    ctx.fillText(glyph, at - w, y);
  }
}

/** The value centred at x, its glyph before it. */
function drawValueCentre(
  i: LayerInput,
  x: StatTile,
  main: string,
  glyph: string | null,
  cx: number,
  y: number,
): void {
  const { ctx } = i;
  ctx.font = valueFont(font.size.md);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const gw = glyph === null ? 0 : ctx.measureText(`${glyph} `).width;
  const start = cx - (gw + ctx.measureText(main).width) / 2;
  if (glyph !== null && nonOk(x.state)) {
    ctx.fillStyle = i.colours.stateText[x.state];
    ctx.fillText(glyph, start, y);
  }
  ctx.fillStyle = i.colours.text;
  ctx.fillText(main, start + gw, y);
}

/** A single bullet's value axis: 5 ticks over the scale in `text-muted` (T22-033). */
function drawAxis(
  i: LayerInput,
  spec: BulletSpec,
  bar: PlotRect,
  horizontal: boolean,
  pos: (v: number) => number,
): void {
  const { ctx } = i;
  for (let k = 0; k < AXIS_TICKS; k++) {
    const v = spec.scale.min + ((spec.scale.max - spec.scale.min) * k) / (AXIS_TICKS - 1);
    const p = pos(v);
    ctx.fillStyle = i.colours.axis;
    const label = formatValue(v, spec.unit);
    if (horizontal) {
      ctx.fillRect(Math.round(p), bar.y + bar.height, 1, 4);
      const align: CanvasTextAlign = k === 0 ? 'left' : k === AXIS_TICKS - 1 ? 'right' : 'center';
      small(ctx, label, p, bar.y + bar.height + 4 + SMALL_LINE / 2, 80, i.colours.axisText, align);
    } else {
      ctx.fillRect(bar.x + bar.width, Math.round(p), 4, 1);
      small(ctx, label, bar.x + bar.width + 6, p, 40, i.colours.axisText, 'left');
    }
  }
}

/** The gauge or bullet layer: every tile of the `stats` frame. */
export function drawGaugeTiles(i: LayerInput, spec: GaugeSpec | BulletSpec): LayerModel {
  const { ctx } = i;
  const tiles = i.data.kind === 'stats' ? i.data.tiles : [];
  const n = tiles.length;
  const rects = gaugeTileRects(spec, n, i.cssW, i.cssH);
  // A bullet grid's columns: one name and one value width for every tile, so the bars align on
  // the shared scale (T22-033).
  let cols: BulletColumns = { name: 0, right: 0 };
  if (spec.kind === 'bullet') {
    for (const x of tiles) {
      const w = bulletWidths(i, spec, x, n > 1 || x.name !== '');
      cols = { name: Math.max(cols.name, w.name), right: Math.max(cols.right, w.right) };
    }
  }
  const matched = matchedKeys(
    i.selection,
    tiles.map((x) => x.key),
  );
  tiles.forEach((x, k) => {
    const r = rects[k];
    if (r === undefined || r.width < 4 || r.height < 4) return;
    const hit = matched?.has(x.key) === true;
    ctx.save();
    if (matched !== null && !hit) ctx.globalAlpha = i.colours.dimmed;
    if (spec.kind === 'gauge') gaugeTile(i, spec, x, r, n > 1);
    else bulletTile(i, spec, x, r, n === 1, n > 1 || x.name !== '', cols);
    if (hit) drawFocusRing(ctx, i.colours, r.x, r.y, r.width, r.height);
    ctx.restore();
  });
  const finite = tiles.map((x) => x.value).filter((v) => Number.isFinite(v));
  const cov = i.data.kind === 'stats' ? i.data.coverage : null;
  const summary: FrameSummary = frameSummary(
    spec.kind,
    i.window,
    layoutPlot(spec.kind, i.cssW, i.cssH, 0),
    cov?.total ?? n,
    cov?.drawn ?? n,
    {
      min: finite.length === 0 ? null : Math.min(...finite),
      max: finite.length === 0 ? null : Math.max(...finite),
      last: tiles[0]?.value ?? null,
    },
    { min: spec.scale.min, max: spec.scale.max, manual: false },
  );
  return {
    summary: cov === null ? summary : { ...summary, coverage: cov },
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}
