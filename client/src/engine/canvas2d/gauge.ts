/**
 * The gauge and the bullet on Canvas 2D (ADR-0057, T22-032, T22-033, T22-023): the tiles of a
 * `stats` frame, laid out by `gaugeTileRects` (shared with the DOM tile buttons), on the interim
 * engine until #69 gives the GPU engine an arc mark (M5) and its bar, text and glyph marks.
 *
 * **Gauge.** A 240° arc open at the bottom with round ends: the track in a neutral (the text
 * colour at 9 %), the value arc from min to the value in its state colour (the series colour
 * without thresholds), a lit tube that brightens to its tip, with a halo and a faint wash inside the
 * arc in the same colour: calm when OK, stronger with severity (VL-004); with
 * `bands` a continuous 4 px ring outside (each threshold band in its state colour at 35 %, the
 * value's band at 100 %, OK bands neutral); on a large arc, ticks inside the track. The value's
 * figures sit at the bowl's optical centre with the unit at half their size and the glyph when
 * non-OK; with a baseline run a labelled notch at b and `▲ … vs 1 d ago` under the value; the foot
 * holds min and max under the ends and, in a grid, the name between them. A tile too small for an
 * arc that holds its value keeps its value and glyph only.
 *
 * **Bullet.** A bar on the shared scale: the ranges at full thickness (18 %, the value's 30 %, OK in
 * `surface-2`), the measure one third thick through the shared bar fill (its sheen), the target a
 * 2 px line two thirds thick in `text`, the baseline a dashed tick; the name left (under, vertical),
 * the value right with its glyph and `vs target` under it, the arrow in the state colour when the
 * miss is on the bad side. A single bullet has a 5-tick value axis.
 *
 * Grid tiles of a gauge sit on lit `surface-2` cards (a hairline ring and a 1 px top light). A selection dims the tiles it does
 * not hold and rings the ones it does (T25-006). Colours come only from `StateEncoding` (T02-004).
 */
import { font, radius, space } from '../../styles/tokens';
import type { FrameData, StatTile } from '../../data/frames';
import { formatValue } from '../../i18n/format';
import { t } from '../../i18n/t';
import { glyphState } from '../../theme/stateColours';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { statDelta } from '../../vis/statDelta';
import { formatMark, formatOf, mappedText } from '../../vis/fieldFormat';
import type { BulletSpec, FrameSummary, GaugeSpec, PlotRect } from '../api';
import { darken, fillBar, grooveFill, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import {
  arcGeometry,
  bandAlpha,
  bandAt,
  gaugeTileRects,
  GAUGE_START,
  GAUGE_SWEEP,
  FOOT_GAP,
  SMALL_LINE,
  TILE_PAD,
  tileSpec,
  unjudgedText,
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
/** The smallest unit font after the figures. */
const MIN_UNIT_PX = font.size.xs - 1;
/** The value's share of the arc's inner diameter (T22-032). */
const VALUE_SHARE = 0.64;
/** The largest value figures (CSS px): twice the display size, on a large dial. */
const VALUE_MAX_PX = font.size.display * 2;
/** The state glyph's size against the figures' (at least the small size), centred on their caps. */
const GLYPH_SHARE = 0.62;
/** The track: the text colour at 9 %, so it reads on the panel and on a card alike. */
const TRACK_ALPHA = 0.09;
/** A non-OK band's tint of the groove; its bright edge carries the colour at full strength (T22-032). */
const BAND_ALPHA = 0.26;
/** The band's bright edge along the groove's rim: its share of the stroke, and its least width. */
const EDGE_SHARE = 0.2;
const EDGE_MIN = 2;
/** How far the value arc deepens towards min (T22-001): a darker shade of its own colour. */
const BASE_DARK = 0.42;
/** The bead at the value: its radius as a share of the stroke. */
const BEAD_SHARE = 0.27;
/** The glow of a value that is OK or has no state, a share of a watch's halo: light, not alarm. */
const CALM_HALO = 0.7;
/** Arcs thinner than this get no sheen across. */
const SHEEN_MIN_ACROSS = 8;
/**
 * The non-OK halo (VL-004): the state colour at its severity's alpha, blurred by 1.5 × the stroke
 * (8 to 20 px); the wash inside the arc in the same colour at a fifth of it.
 */
const HALO_ALPHA = { watch: 0.35, degraded: 0.45, failing: 0.6 } as const;
const HALO_MIN = 8;
const HALO_MAX = 20;
const WASH_SHARE = 0.2;
const LIGHT_HALO = 0.6;
/** The ticks inside the track: on arcs of at least this radius, gap and lengths in CSS px. */
const TICKS_MIN_RADIUS = 72;
const TICK_GAP = 4;
const TICK_MINOR = 3;
const TICK_MAJOR = 6;
/** The value's lift above the arc's centre, as a share of its inner radius (optical centre). */
const OPTICAL_LIFT = 0.08;
/** How far the baseline's tick runs past the track's edges (CSS px). */
const BASELINE_OVER = 3;
/** A state's caption over a single gauge's value. */
const CAPTION_FONT = `${String(font.weight.medium)} ${String(font.size.xs)}px ${font.family.ui}`;
/** The scale's min and max text. */
const SMALL_FONT = `${String(font.size.xs)}px ${font.family.ui}`;
/** A bullet bar is at most this thick (CSS px). */
const MAX_BAR = 28;
/** The ticks of a single bullet's value axis (T22-033). */
const AXIS_TICKS = 5;
/** The dashed baseline tick's pattern. */
const DASH = [3, 2] as const;

const valueFont = (px: number): string =>
  `${String(font.weight.semibold)} ${String(px)}px ${font.family.ui}`;
const unitFont = (px: number): string =>
  `${String(font.weight.medium)} ${String(px)}px ${font.family.ui}`;
const glyphFont = (px: number): string => `${String(px)}px ${font.family.ui}`;
const glyphPx = (px: number): number => Math.max(font.size.sm, Math.round(px * GLYPH_SHARE));

type NonOk = 'watch' | 'degraded' | 'failing';
const nonOk = (s: StatTile['state']): s is NonOk =>
  s === 'watch' || s === 'degraded' || s === 'failing';

/**
 * The colour of a tile's value mark: its state's, or its series colour without one; muted when neither
 * the panel's thresholds (#565) nor a value mapping judge it, so that it does not look healthy.
 */
function markColour(i: LayerInput, x: StatTile, unjudged: boolean): string {
  if (x.state !== null && (x.state !== 'unknown' || x.mapped === true))
    return i.colours.state[x.state];
  if (unjudged) return i.colours.axisText;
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

/** A value's text split for the type: the figures and the unit after them (`87 %` → 87, %). */
export function splitValue(text: string): { figures: string; unit: string } {
  const m = /^(.*\d)\s(\D+)$/u.exec(text);
  return m === null ? { figures: text, unit: '' } : { figures: m[1] ?? text, unit: m[2] ?? '' };
}

/** The unit's size against the figures': a quiet tail that keeps the number the reading. */
const UNIT_SHARE = 0.5;

/**
 * The value with its glyph, centred at (x, y) in a font fitted to `room` (at most `maxPx`): the
 * figures in the value face, the unit after them at half the size in `text-muted`, on the same
 * baseline. Returns the figures' size.
 */
function valueText(
  i: LayerInput,
  x: StatTile,
  text: string,
  cx: number,
  cy: number,
  room: number,
  maxPx: number,
  withGlyph = true,
): number {
  const { ctx } = i;
  const mapped = i.spec.kind === 'gauge' && isMapped(i.spec, x);
  const { unit: tail, ...split } = mapped ? { figures: text, unit: '' } : splitValue(text);
  let { figures } = split;
  const state = withGlyph ? glyphState(x) : null;
  const glyph = state === null ? null : StateEncoding[state].glyph;
  const widths = (px: number) => {
    ctx.font = valueFont(px);
    const fw = ctx.measureText(figures).width;
    const space = ctx.measureText(' ').width;
    ctx.font = unitFont(Math.max(MIN_UNIT_PX, Math.round(px * UNIT_SHARE)));
    const uw = tail === '' ? 0 : ctx.measureText(tail).width + space * 0.5;
    ctx.font = glyphFont(glyphPx(px));
    const gw = glyph === null ? 0 : ctx.measureText(glyph).width + space;
    return { fw, uw, gw, all: fw + uw + gw };
  };
  let px = Math.max(MIN_VALUE_PX, Math.floor(maxPx));
  const wide = widths(px).all;
  if (wide > room && wide > 0) px = Math.max(MIN_VALUE_PX, Math.floor((px * room) / wide));
  const { gw, all } = widths(px);
  if (mapped && all > room) {
    ctx.font = valueFont(px);
    figures = fitText(ctx, figures, room - gw) ?? '…';
  }
  const w = widths(px);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  // The figures' cap height sits centred on cy (Inter's caps are ~0.73 em).
  const base = cy + px * 0.36;
  let at = cx - w.all / 2;
  if (glyph !== null && state !== null) {
    const gpx = glyphPx(px);
    ctx.font = glyphFont(gpx);
    ctx.fillStyle = i.colours.stateText[state];
    ctx.fillText(glyph, at, base - px * 0.36 + gpx * 0.4);
    at += w.gw;
  }
  ctx.font = valueFont(px);
  ctx.fillStyle = i.colours.text;
  ctx.fillText(figures, at, base);
  if (tail !== '') {
    ctx.font = unitFont(Math.max(MIN_UNIT_PX, Math.round(px * UNIT_SHARE)));
    ctx.fillStyle = i.colours.axisText;
    ctx.fillText(tail, at + w.fw + (w.uw - ctx.measureText(tail).width), base);
  }
  return px;
}

/** An arc stroke from `a0` to `a1` on radius `r` around the arc's centre. */
function strokeArc(
  ctx: Ctx2D,
  g: ArcGeometry,
  r: number,
  a0: number,
  a1: number,
  colour: string | CanvasGradient,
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
  ctx.lineCap = 'butt';
  ctx.strokeStyle = i.colours.ghost;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.restore();
}

const baselineOf = (d: FrameData) => (d.kind === 'stats' ? d.coverage.baseline : null);

/**
 * A grid tile's card: `surface-2` at the card radius, a hairline ring and a 1 px top light (the
 * `elevation.card` highlight, no shadow), so the tiles sit as one set of lit cards.
 */
function card(i: LayerInput, r: PlotRect): void {
  const { ctx } = i;
  roundRect(ctx, r, radius.md);
  ctx.fillStyle = i.colours.chip;
  ctx.fill();
  if (i.plain === true) return;
  ctx.strokeStyle = i.colours.hairline;
  ctx.lineWidth = 1;
  roundRect(
    ctx,
    { x: r.x + 0.5, y: r.y + 0.5, width: r.width - 1, height: r.height - 1 },
    radius.md,
  );
  ctx.stroke();
  ctx.fillStyle = i.colours.cardHighlight;
  ctx.fillRect(r.x + radius.md, r.y + 1, r.width - 2 * radius.md, 1);
}

/**
 * The value arc (T22-032, T22-001): its colour from min to the value with round ends; then, unless
 * plain, its value-axis ramp (the tile's ground over the arc, `1 − BASE_ALPHA` at min to clear at
 * the value, then a lit tip) and the tube's light across the ring. Every value glows in its
 * colour; a non-OK one stronger, with its state's severity (VL-004: it encodes health with the glyph).
 */
function valueArc(
  i: LayerInput,
  g: ArcGeometry,
  at: number,
  colour: string,
  state: StatTile['state'],
  /** False: no light of its own (an unjudged tile). */
  lit: boolean,
): void {
  const { ctx } = i;
  const plain = i.plain === true;
  ctx.save();
  if (!plain && lit) {
    ctx.shadowColor = withAlpha(
      nonOk(state) ? i.colours.state[state] : colour,
      nonOk(state) ? haloAlpha(i, state) : haloAlpha(i, 'watch') * CALM_HALO,
    );
    ctx.shadowBlur = Math.min(HALO_MAX, Math.max(HALO_MIN, 1.5 * g.stroke));
  }
  strokeArc(ctx, g, g.radius, GAUGE_START, at, colour, g.stroke);
  ctx.restore();
  if (plain) return;
  const shade = onLight(i) ? LIGHT_SHADE : 1;
  const k = (at - GAUGE_START) / (2 * Math.PI);
  if (k > 0.01) {
    // Deep at min, its own colour from half way, bright at the value; opaque, so it never greys.
    const deepest = darken(colour, BASE_DARK * shade);
    const tip = lighten(colour, 0.28);
    const ramp = ctx.createConicGradient(GAUGE_START, g.cx, g.cy);
    ramp.addColorStop(0, deepest);
    ramp.addColorStop(Math.min(1, k * 0.55), colour);
    ramp.addColorStop(Math.min(1, k), tip);
    ramp.addColorStop(Math.min(1, k + 0.08), tip);
    ramp.addColorStop(Math.min(1, k + 0.081), deepest);
    ramp.addColorStop(1, deepest);
    strokeArc(ctx, g, g.radius, GAUGE_START, at, ramp, g.stroke);
  }
  if (g.stroke >= SHEEN_MIN_ACROSS) {
    // The arc is a tube (T22-001, as a donut's ring): its crown lit, both edges turning away.
    const r0 = g.radius - g.stroke / 2;
    const r1 = g.radius + g.stroke / 2;
    const deep = darken(colour, 0.7);
    const crown = lighten(colour, 0.6);
    const tube = ctx.createRadialGradient(g.cx, g.cy, r0, g.cx, g.cy, r1);
    tube.addColorStop(0, withAlpha(deep, 0.55 * shade));
    tube.addColorStop(0.28, withAlpha(deep, 0.08));
    tube.addColorStop(0.58, withAlpha(crown, 0.34));
    tube.addColorStop(0.8, withAlpha(deep, 0.04));
    tube.addColorStop(1, withAlpha(deep, 0.5 * shade));
    strokeArc(ctx, g, g.radius, GAUGE_START, at, tube, g.stroke);
  }
  if (lit) bead(i, g, at, colour);
}

/** The value's bead: a white-hot point in its own glow at the arc's end, where the eye should land. */
function bead(i: LayerInput, g: ArcGeometry, at: number, colour: string): void {
  const { ctx } = i;
  const x = g.cx + g.radius * Math.cos(at);
  const y = g.cy + g.radius * Math.sin(at);
  const dot = (r: number, fill: string | CanvasGradient): void => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fillStyle = fill;
    ctx.fill();
  };
  const hot = lighten(colour, 0.92);
  const reach = g.stroke * 1.25;
  const bloom = ctx.createRadialGradient(x, y, 0, x, y, reach);
  bloom.addColorStop(0, withAlpha(lighten(colour, 0.5), 0.6));
  bloom.addColorStop(0.45, withAlpha(colour, 0.24));
  bloom.addColorStop(1, withAlpha(colour, 0));
  dot(reach, bloom);
  dot(Math.max(1.75, g.stroke * BEAD_SHARE), hot);
}

/**
 * The dial's face: a lit disc inside the ring with a fine rim, brightest at the top and clear by the
 * arc's ends, so the foot's text stands on the tile. In the text colour, so it works on any ground.
 */
function face(i: LayerInput, g: ArcGeometry): void {
  const { ctx } = i;
  const r = g.radius - g.stroke / 2 - 1;
  const fade = (top: number): CanvasGradient => {
    const f = ctx.createLinearGradient(g.cx, g.cy - r, g.cx, g.cy + r * 0.5);
    f.addColorStop(0, withAlpha(i.colours.text, top));
    f.addColorStop(0.55, withAlpha(i.colours.text, top * 0.32));
    f.addColorStop(1, withAlpha(i.colours.text, 0));
    return f;
  };
  ctx.beginPath();
  ctx.arc(g.cx, g.cy, r, 0, 2 * Math.PI);
  ctx.fillStyle = fade(0.11);
  ctx.fill();
  strokeArc(ctx, g, r - 0.5, GAUGE_START, GAUGE_START + GAUGE_SWEEP, fade(0.34), 1);
}

/** The empty track as a groove: shaded along its outer edge, lit along its inner one. */
function groove(i: LayerInput, g: ArcGeometry, end: number): void {
  if (g.stroke < SHEEN_MIN_ACROSS) return;
  const r0 = g.radius - g.stroke / 2;
  const r1 = g.radius + g.stroke / 2;
  const s = i.ctx.createRadialGradient(g.cx, g.cy, r0, g.cx, g.cy, r1);
  const black = darken(i.colours.background, 1);
  const shade = onLight(i) ? LIGHT_SHADE : 1;
  s.addColorStop(0, withAlpha(i.colours.text, 0.16));
  s.addColorStop(0.14, withAlpha(black, 0.04));
  s.addColorStop(0.6, withAlpha(black, 0.2 * shade));
  s.addColorStop(1, withAlpha(black, 0.46 * shade));
  strokeArc(i.ctx, g, g.radius, GAUGE_START, end, s, g.stroke);
}

/**
 * The threshold bands on the track itself (T22-032, T22-023): each non-OK band's stretch of the
 * track in its state colour at `BAND_ALPHA`, so the scale reads as one ring and the value arc runs
 * over it; the round ends stay at min and max (each band clipped to its own sector).
 */
function trackBands(i: LayerInput, spec: GaugeSpec, g: ArcGeometry): void {
  const { ctx } = i;
  const cap = g.stroke / g.radius;
  const reach = g.radius + g.stroke;
  ctx.save();
  ctx.lineCap = 'round';
  for (const b of spec.ranges) {
    if (b.state === 'ok') continue;
    const a0 = valueAngle(g, spec.scale, b.from);
    const a1 = valueAngle(g, spec.scale, b.to);
    if (!(a1 > a0)) continue;
    const c0 = b.from <= spec.scale.min ? a0 - cap : a0;
    const c1 = b.to >= spec.scale.max ? a1 + cap : a1;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(g.cx, g.cy);
    ctx.arc(g.cx, g.cy, reach, c0, c1);
    ctx.closePath();
    ctx.clip();
    const own = i.colours.state[b.state];
    strokeArc(ctx, g, g.radius, a0, a1, withAlpha(own, BAND_ALPHA), g.stroke);
    const edge = Math.max(EDGE_MIN, g.stroke * EDGE_SHARE);
    strokeArc(ctx, g, g.radius + (g.stroke - edge) / 2, a0, a1, own, edge);
    ctx.restore();
  }
  ctx.restore();
}

/**
 * The scale's ticks inside the track (M1): eleven at every tenth in `chart-axis`, the threshold
 * steps longer in their state's text colour. Only on an arc large enough to hold them.
 */
function ticks(i: LayerInput, spec: GaugeSpec, g: ArcGeometry): void {
  if (g.radius < TICKS_MIN_RADIUS) return;
  const { ctx } = i;
  const r1 = g.radius - g.stroke / 2 - TICK_GAP;
  const line = (a: number, len: number, colour: string, w: number): void => {
    ctx.beginPath();
    ctx.moveTo(g.cx + r1 * Math.cos(a), g.cy + r1 * Math.sin(a));
    ctx.lineTo(g.cx + (r1 - len) * Math.cos(a), g.cy + (r1 - len) * Math.sin(a));
    ctx.strokeStyle = colour;
    ctx.lineWidth = w;
    ctx.stroke();
  };
  ctx.save();
  ctx.lineCap = 'butt';
  for (let k = 0; k <= 10; k++) {
    const a = GAUGE_START + (GAUGE_SWEEP * k) / 10;
    line(a, k % 5 === 0 ? TICK_MAJOR : TICK_MINOR, i.colours.axis, 1);
  }
  for (const t of spec.thresholds ?? []) {
    if (!(t.value > spec.scale.min && t.value < spec.scale.max)) continue;
    line(valueAngle(g, spec.scale, t.value), TICK_MAJOR, i.colours.stateText[t.state], 1.5);
  }
  ctx.restore();
}

/** Whether the ground is light: shade there is ink, not depth, so it is drawn at `LIGHT_SHADE`. */
function onLight(i: LayerInput): boolean {
  const bg = i.colours.background;
  const lum = (k: number): number => parseInt(bg.slice(k, k + 2), 16) / 255;
  return /^#[0-9a-fA-F]{6}/.test(bg) && 0.3 * lum(1) + 0.59 * lum(3) + 0.11 * lum(5) > 0.5;
}
const LIGHT_SHADE = 0.4;

/**
 * A state's halo alpha: its severity's, at 60 % on a light ground, where a coloured blur reads as
 * a smudge rather than light.
 */
function haloAlpha(i: LayerInput, state: NonOk): number {
  return HALO_ALPHA[state] * (onLight(i) ? LIGHT_HALO : 1);
}

/**
 * The wash inside the arc (VL-004, with the halo): its colour from a fifth of the
 * halo's alpha at the centre to clear at the track, so the whole dial takes the state's light.
 */
function wash(i: LayerInput, g: ArcGeometry, x: StatTile, own: string): void {
  const { ctx } = i;
  const ri = g.radius - g.stroke / 2;
  const w = ctx.createRadialGradient(g.cx, g.cy, 0, g.cx, g.cy, ri);
  const colour = nonOk(x.state) ? i.colours.state[x.state] : own;
  const alpha = nonOk(x.state) ? haloAlpha(i, x.state) : haloAlpha(i, 'watch') * CALM_HALO;
  w.addColorStop(0, withAlpha(colour, alpha * WASH_SHARE));
  w.addColorStop(1, withAlpha(colour, 0));
  ctx.beginPath();
  ctx.arc(g.cx, g.cy, ri, 0, 2 * Math.PI);
  ctx.fillStyle = w;
  ctx.fill();
}

/**
 * The baseline's mark (T22-012): a short `text-muted` tick across the track at b, a little past
 * either edge; the tile's readout names it (`72 % 1 d ago`) and the delta line under the value
 * says `vs 1 d ago`.
 */
function baselineMark(i: LayerInput, g: ArcGeometry, a: number): void {
  const { ctx } = i;
  const r0 = g.radius - g.stroke / 2 - BASELINE_OVER;
  const r1 = g.radius + g.stroke / 2 + BASELINE_OVER;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = i.colours.ghost;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(g.cx + r0 * Math.cos(a), g.cy + r0 * Math.sin(a));
  ctx.lineTo(g.cx + r1 * Math.cos(a), g.cy + r1 * Math.sin(a));
  ctx.stroke();
  ctx.restore();
}

/**
 * A state's name with its glyph, `◐ Watch`, so the state never rests on colour alone (VIZ-067).
 */
const stateName = (state: State): string =>
  `${StateEncoding[state].glyph} ${t(StateEncoding[state].label)}`;

/** A single gauge's caption, its state's name or why it has none, centred at (x, y) in `ink`. */
function stateCaption(
  i: LayerInput,
  text: string,
  ink: string,
  x: number,
  y: number,
  room: number,
): boolean {
  const { ctx } = i;
  ctx.font = CAPTION_FONT;
  if (ctx.measureText(text).width > room) return false;
  ctx.fillStyle = ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y);
  return true;
}

/** A tile's value in its field's format, `–` or its own text without one. */
const tileText = (spec: GaugeSpec | BulletSpec, x: StatTile): string =>
  formatMark(x.value, formatOf(spec.fieldFormat, x.key, spec.unit), '–');

/** Whether that is a value mapping's text (T28-005): cut like a name, never split into figures and unit. */
const isMapped = (spec: GaugeSpec | BulletSpec, x: StatTile): boolean =>
  mappedText(x.value, formatOf(spec.fieldFormat, x.key, spec.unit)) !== null;

/** A bullet's value text; a mapping's (T28-005) is cut to `room`, its glyph's taken off. */
function bulletText(
  { ctx }: LayerInput,
  spec: BulletSpec,
  x: StatTile,
  glyph: string | null,
  room: number,
): string {
  const text = tileText(spec, x);
  if (!isMapped(spec, x)) return text;
  ctx.font = valueFont(font.size.md);
  const left = room - (glyph === null ? 0 : ctx.measureText(`${glyph} `).width);
  return ctx.measureText(text).width <= left ? text : (fitText(ctx, text, left) ?? '…');
}

/** One gauge tile in `r`, of the frame's spec `all`. */
function gaugeTile(i: LayerInput, all: GaugeSpec, x: StatTile, r: PlotRect, grid: boolean): void {
  const { ctx } = i;
  const spec = tileSpec(all, x.key);
  const state = glyphState(x);
  // A mapped state is one, whatever the panel's thresholds are about.
  const why = x.state === null ? unjudgedText(all, x.key) : null;
  const main = tileText(spec, x);
  if (grid) card(i, r);
  const ring = spec.bands && spec.ranges.length > 0;
  const g = arcGeometry(r, { named: grid, ring });
  const d =
    spec.baselineOffset === undefined || x.baseline === null
      ? null
      : statDelta(
          x.value,
          x.baseline,
          baselineOf(i.data),
          formatOf(all.fieldFormat, x.key, all.unit),
        ).text;
  if (g === null) {
    // The small-tile rule (T22-032): the value and glyph, the name under them in a grid.
    const cy = r.y + r.height / 2 - (grid ? SMALL_LINE / 2 : 0);
    const px = valueText(i, x, main, r.x + r.width / 2, cy, r.width - 4, r.height * 0.42);
    if (grid) {
      small(
        ctx,
        x.name,
        r.x + r.width / 2,
        cy + px / 2 + SMALL_LINE / 2 + 1,
        r.width - 4,
        i.colours.axisText,
        'center',
      );
    }
    return;
  }
  const track = withAlpha(i.colours.text, TRACK_ALPHA);
  const end = GAUGE_START + GAUGE_SWEEP;
  ctx.save();
  ctx.lineCap = 'round';
  strokeArc(
    ctx,
    g,
    g.radius,
    GAUGE_START,
    end,
    i.plain === true ? i.colours.chip : track,
    g.stroke,
  );
  if (i.plain !== true) {
    groove(i, g, end);
    face(i, g);
  }
  if (ring) trackBands(i, spec, g);
  ticks(i, spec, g);
  const at = valueAngle(g, spec.scale, x.value);
  if (Number.isFinite(x.value) && at > GAUGE_START) {
    const colour = markColour(i, x, why !== null);
    if (i.plain !== true && why === null) wash(i, g, x, colour);
    valueArc(i, g, at, colour, x.state, why === null);
  }
  if (d !== null && x.baseline !== null && Number.isFinite(x.baseline))
    baselineMark(i, g, valueAngle(g, spec.scale, x.baseline));
  ctx.restore();
  // The value in the arc's bowl, scaled with it (fitted to 64 % of the inner diameter, at most
  // VALUE_MAX_PX) and set a little above the centre, where the eye finds the middle of a 240° arc;
  // the delta under it, quieter.
  const ri = g.radius - g.stroke / 2;
  const inner = 2 * ri;
  const vy = g.cy - ri * OPTICAL_LIFT;
  const px = valueText(
    i,
    x,
    main,
    g.cx,
    vy,
    inner * VALUE_SHARE,
    Math.min(VALUE_MAX_PX, inner * 0.3),
    false,
  );
  // A single tile names a non-OK state above the value (a grid tile beside its name, below).
  const caption = state === null ? why : stateName(state);
  if (!grid && caption !== null) {
    const cy = vy - px * 0.36 - space['2'] - SMALL_LINE / 2;
    const ink = state === null ? i.colours.axisText : i.colours.stateText[state];
    if (cy - SMALL_LINE / 2 >= g.cy - ri * 0.8) stateCaption(i, caption, ink, g.cx, cy, 1.4 * ri);
  }
  if (d !== null && spec.baselineOffset !== undefined) {
    const text = t('gauge.deltaAgo', { delta: d, offset: t(`stat.offset.${spec.baselineOffset}`) });
    const dy = vy + px * 0.36 + SMALL_LINE / 2 + space['2'];
    if (dy + SMALL_LINE / 2 <= g.cy + ri * 0.5 + SMALL_LINE) {
      ctx.font = SMALL_FONT;
      const room = Math.min(r.width - 2 * TILE_PAD, 1.6 * ri);
      // `vs 1 d ago` goes before the delta itself is cut.
      const fitted =
        ctx.measureText(text).width <= room
          ? text
          : ctx.measureText(d).width <= room
            ? d
            : fitText(ctx, d, room);
      if (fitted !== null) tiny(ctx, fitted, g.cx, dy, i.colours.axisText);
    }
  }
  // The foot, clear under the arc's ends: min and max under the ends and, in a grid, the name
  // between them; the ends' labels give way when the name needs their room.
  const footY = Math.min(
    r.y + r.height - TILE_PAD - SMALL_LINE / 2 + 2,
    g.cy + g.radius * 0.5 + g.stroke / 2 + FOOT_GAP + SMALL_LINE / 2,
  );
  const dx = g.radius * Math.cos(GAUGE_START);
  const lo = formatValue(spec.scale.min, spec.unit);
  const hi = formatValue(spec.scale.max, spec.unit);
  ctx.font = SMALL_FONT;
  const lw = ctx.measureText(lo).width;
  const hw = ctx.measureText(hi).width;
  const named = grid && x.name !== '';
  ctx.font = BAR_FONT;
  // A non-OK name carries its glyph before it, an unjudged one the reason after it.
  const nameText =
    state !== null
      ? `${StateEncoding[state].glyph} ${x.name}`
      : why === null
        ? x.name
        : `${x.name} ${why}`;
  const nw = named ? ctx.measureText(nameText).width : 0;
  const between = g.cx - dx - hw / 2 - (g.cx + dx + lw / 2) - 2 * space['2'];
  const ends =
    between >= (named ? nw : 0) && g.cx + dx - lw / 2 >= r.x && g.cx - dx + hw / 2 <= r.x + r.width;
  if (ends) {
    tiny(ctx, lo, g.cx + dx, footY, i.colours.axisText);
    tiny(ctx, hi, g.cx - dx, footY, i.colours.axisText);
  }
  if (named) {
    const room = ends ? between : r.width - 2 * TILE_PAD;
    if (why !== null && nw <= room) {
      const start = g.cx - nw / 2;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = i.colours.text;
      ctx.fillText(x.name, start, footY);
      ctx.fillStyle = i.colours.axisText;
      ctx.fillText(why, start + ctx.measureText(`${x.name} `).width, footY);
      return;
    }
    if (state === null) {
      small(ctx, x.name, g.cx, footY, room, i.colours.text, 'center');
      return;
    }
    // A non-OK tile's name carries its state's glyph before it, in the state's text colour.
    const glyph = `${StateEncoding[state].glyph} `;
    ctx.font = BAR_FONT;
    const gw = ctx.measureText(glyph).width;
    const fitted =
      ctx.measureText(x.name).width <= room - gw ? x.name : fitText(ctx, x.name, room - gw);
    const w = fitted === null ? 0 : ctx.measureText(fitted).width;
    const left = g.cx - (gw + w) / 2;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = i.colours.stateText[state];
    ctx.fillText(glyph.trim(), left, footY);
    if (fitted === null) return;
    ctx.fillStyle = i.colours.text;
    ctx.fillText(fitted, left + gw, footY);
  }
}

/** Small scale text (`SMALL_FONT`) centred at (x, y). */
function tiny(ctx: Ctx2D, text: string, x: number, y: number, colour: string): void {
  ctx.font = SMALL_FONT;
  ctx.fillStyle = colour;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y);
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
function bulletWidths(i: LayerInput, all: BulletSpec, x: StatTile, named: boolean): BulletColumns {
  const { ctx } = i;
  const spec = tileSpec(all, x.key);
  const main = tileText(spec, x);
  const state = glyphState(x);
  const glyph = state === null ? null : StateEncoding[state].glyph;
  const vs = underValue(all, spec, x);
  ctx.font = valueFont(font.size.md);
  const valueW = ctx.measureText(glyph === null ? main : `${glyph} ${main}`).width;
  ctx.font = BAR_FONT;
  const vsW = vs === null ? 0 : ctx.measureText(vs.text).width;
  const name = named && x.name !== '' ? ctx.measureText(x.name).width + TILE_PAD : 0;
  return { name, right: Math.max(valueW, vsW) + TILE_PAD };
}

function bulletTile(
  i: LayerInput,
  all: BulletSpec,
  x: StatTile,
  r: PlotRect,
  single: boolean,
  named: boolean,
  cols: BulletColumns,
): void {
  const { ctx } = i;
  const spec = tileSpec(all, x.key);
  const ink = markColour(i, x, unjudgedText(all, x.key) !== null);
  const horizontal = spec.orientation === 'horizontal';
  const pad = TILE_PAD;
  const state = glyphState(x);
  const glyph = state === null ? null : StateEncoding[state].glyph;
  const vs = underValue(all, spec, x);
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
    drawValueRight(i, x, bulletText(i, spec, x, glyph, rightW - pad), glyph, vx, vy);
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
    drawValueCentre(i, x, bulletText(i, spec, x, glyph, r.width - 4), glyph, r.x + r.width / 2, vy);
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
  // The bar is a groove, as a dial's ring; each non-OK range has its edge in the full colour.
  if (i.plain !== true) {
    ctx.fillStyle = grooveFill(ctx, i.colours, bar.x, bar.y, bar.width, bar.height, horizontal);
    ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
  }
  for (const b of ranges) {
    if (b.state === 'ok') continue;
    const a = pos(b.from);
    const z = pos(b.to);
    ctx.fillStyle = i.colours.state[b.state];
    if (horizontal) ctx.fillRect(a, bar.y + bar.height - EDGE_MIN, z - a, EDGE_MIN);
    else ctx.fillRect(bar.x, z, EDGE_MIN, a - z);
  }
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
        ink,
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
        ink,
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

/** What stands under a bullet's value: `vs target`, or why the panel does not judge it (#565). */
function underValue(all: BulletSpec, spec: BulletSpec, x: StatTile): ReturnType<typeof vsText> {
  const why = x.state === null ? unjudgedText(all, x.key) : null;
  return why === null ? vsText(spec, x) : { text: why, arrowState: null };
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
  const state = glyphState(x);
  if (glyph !== null && state !== null) {
    const w = ctx.measureText(main).width + ctx.measureText(' ').width;
    ctx.fillStyle = i.colours.stateText[state];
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
  const state = glyphState(x);
  if (glyph !== null && state !== null) {
    ctx.fillStyle = i.colours.stateText[state];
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
  // A bullet grid's columns: one name and one value width for every tile, so the bars align
  // (T22-033).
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
