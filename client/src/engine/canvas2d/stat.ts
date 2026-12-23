/**
 * The stat on Canvas 2D (ADR-0022, ADR-0051; #282 Part 2a §4.4, T22 §4.2): one tile, or a grid of
 * tiles from `stats` data, on the interim engine until #69 gives the GPU engine its marks (M8 text,
 * M1 sparkline, M3 tile fill, M9 glyphs).
 *
 * **One tile** (series, scalar, or one `stats` tile): the value centred, the DOM subline under it,
 * a full-bleed sparkline under the head. A tile with no state, name or baseline draws exactly what
 * the series did before (`stat-sparkline`). Its delta and its name
 * (`valueAndName`) are centred at the tile's foot, in `text-muted`; `name` draws the name in the value's place.
 *
 * **A grid** (`statGrid`): each tile on a `surface-2` card of `radius-xs`, its name (always shown
 * in a grid, T22-004), its value fitted to the tile, the delta (T22-012) and, with room, its
 * sparkline (in its series colour, a total's in a colour of its panel's title). Colour (`colourMode`): `value` a non-OK value in its
 * state's text colour (an OK value stays in the text colour, so problems stand out, T22-023),
 * `background` a wash of the state colour rising from the foot, `none` neither. Every non-OK
 * tile draws its glyph before the value (VIZ-067, T22-023), and colours come only from
 * `StateColours` (T02-004). A selection dims the tiles it does not hold (T25-006) and rings the
 * ones it does.
 */
import { font, radius, size, space } from '../../styles/tokens';
import { statValue, type FrameData, type SeriesFrame, type StatTile } from '../../data/frames';
import { formatField, formatOf } from '../../vis/fieldFormat';
import { StateColours } from '../../theme/stateColours';
import { statDelta } from '../../vis/statDelta';
import type { PlotRect, StatSpec, ValueRange } from '../api';
import { darken, isLight, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { BAR_FONT, layoutPlot, SPARK_MIN_H, statHead, statValuePx, statValueY } from './layout';
import { seriesColourIndex, withAlpha } from './palette';
import { drawFocusRing, matchedKeys } from './selection';
import { drawSparkline, finiteInWindow } from './sparkline';
import { statGrid, statHasTrend, statTextMode } from './statLayout';
import { splitValue } from './gauge';
import { frameSummary } from './summary';
import { fillTabular, tabularWidth } from './tabular';
import { distinctLabels, fitText } from './text';

/**
 * A tile's wash at its foot, by what it says (T22 §4.2): under `background` a problem burns
 * stronger than an OK, so problems still stand out (T22-023); a plain tile glows faintly in its own
 * colour. The wash is clear at the head, where the text is. On a dark ground the light hues are held
 * back, so the text on them keeps 4.5:1 (VL-009).
 */
export const WASH = {
  dark: { ok: 0.32, watch: 0.36, degraded: 0.46, failing: 0.62, unknown: 0.32 },
  light: { ok: 0.4, watch: 0.62, degraded: 0.62, failing: 0.62, unknown: 0.4 },
  plain: 0.16,
} as const;
/** The tile's inner padding. */
const PAD = space['2'];
/** The smallest value font in a grid tile. */
const MIN_VALUE_PX = font.size.sm;
/** A grid tile draws its sparkline only with at least this much height under its text. */
const MIN_SPARK_PX = size['chart-sparkline'] / 2;
/** The name and delta line: `font.size.sm` in the UI sans. */
const LINE_H = Math.ceil(font.size.sm * font.lineHeight.tight);

const valueFont = (px: number): string =>
  `${String(font.weight.bold)} ${String(px)}px ${font.family.ui}`;

/** The unit's size against the figures'. */
const UNIT_SHARE = 0.55;
const unitFont = (px: number): string =>
  `${String(font.weight.medium)} ${String(px * UNIT_SHARE)}px ${font.family.ui}`;

/**
 * The figures' fill: the text colour at their caps, taking on the tile's own colour towards their
 * feet. A problem's figures keep their state's flat colour, and plain ones the text colour.
 */
function figuresFill(
  i: LayerInput,
  text: string,
  own: string,
  y: number,
  px: number,
): string | CanvasGradient {
  if (i.plain === true || own === '' || text !== i.colours.text) return text;
  const g = i.ctx.createLinearGradient(0, y - px * 0.36, 0, y + px * 0.4);
  g.addColorStop(0, text);
  g.addColorStop(0.3, text);
  g.addColorStop(1, mix(text, own, 0.5));
  return g;
}

/** `a` mixed towards `b` by `k`, both `#RRGGBB`. */
function mix(a: string, b: string, k: number): string {
  const at = (h: string, n: number): number => parseInt(h.slice(n, n + 2), 16);
  const ch = (n: number): string =>
    Math.round(at(a, n) + (at(b, n) - at(a, n)) * k)
      .toString(16)
      .padStart(2, '0');
  return `${a.slice(0, 1)}${ch(1)}${ch(3)}${ch(5)}`.toUpperCase();
}

/** A delta of the usual length (`statDelta`): the room a tile with a baseline run keeps for one. */
const DELTA_ROOM = '▲ 88.8 %';

const isNonOk = (s: StatTile['state']): boolean =>
  s === 'watch' || s === 'degraded' || s === 'failing';

/** The tiles a frame draws: a `stats` frame's, else one stateless tile of the series or scalar. */
function tilesOf(data: FrameData): readonly StatTile[] {
  if (data.kind === 'stats') return data.tiles;
  const first = data.kind === 'series' ? data.series[0] : undefined;
  return [
    {
      key: first?.key ?? '',
      labels: first?.labels ?? {},
      name: '',
      value: statValue(data),
      state: null,
      baseline: null,
      anomaly: null,
      spark: first === undefined ? null : { timestamps: first.timestamps, values: first.values },
    },
  ];
}

/** An empty `stats` frame's tile: no value. */
const NO_TILE: StatTile = Object.freeze({
  key: '',
  labels: {},
  name: '',
  value: NaN,
  state: null,
  baseline: null,
  anomaly: null,
  spark: null,
});

const sparkSeries = (x: StatTile): SeriesFrame | null =>
  x.spark === null
    ? null
    : { key: x.key, labels: x.labels, timestamps: x.spark.timestamps, values: x.spark.values };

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

/** A tile's lit ground: `colour` rising from clear at the head to `strength` at the foot. */
function wash(ctx: Ctx2D, r: PlotRect, colour: string, strength: number): void {
  const g = ctx.createLinearGradient(r.x, r.y, r.x + r.width * 0.25, r.y + r.height);
  g.addColorStop(0, withAlpha(colour, strength * 0.12));
  g.addColorStop(0.45, withAlpha(colour, strength * 0.42));
  g.addColorStop(1, withAlpha(colour, strength));
  ctx.fillStyle = g;
  ctx.fillRect(r.x, r.y, r.width, r.height);
  const x = r.x + r.width;
  const y = r.y + r.height;
  const reach = Math.max(r.width, r.height) * 0.65;
  const glow = ctx.createRadialGradient(x, y, 0, x, y, reach);
  glow.addColorStop(0, withAlpha(lighten(colour, 0.2), strength * 0.4));
  glow.addColorStop(1, withAlpha(colour, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(r.x, r.y, r.width, r.height);
}

/** The wash of `x`: its state's under `background`, else its own colour's; null when plain. */
function washOf(
  i: LayerInput,
  spec: StatSpec,
  x: StatTile,
  own: string,
): { colour: string; strength: number } | null {
  if (i.plain === true) return null;
  if ((spec.colourMode ?? 'value') === 'background' && x.state !== null) {
    const strength = WASH[isLight(i.colours.background) ? 'light' : 'dark'][x.state];
    return { colour: i.colours.state[x.state], strength };
  }
  return own === '' ? null : { colour: own, strength: WASH.plain };
}

/** Whether `x` stands on its state's colour, so its text takes the full text colour and its glyph a stronger tone. */
const onStateGround = (i: LayerInput, spec: StatSpec, x: StatTile): boolean =>
  spec.colourMode === 'background' && x.state !== null && i.plain !== true;

/** The glyph's colour: its state's text colour, further from that state's ground when it is on it. */
function glyphColour(
  i: LayerInput,
  spec: StatSpec,
  x: StatTile,
  s: NonNullable<StatTile['state']>,
): string {
  const own = i.colours.stateText[s];
  if (!onStateGround(i, spec, x)) return own;
  return isLight(i.colours.background) ? darken(own, 0.35) : lighten(own, 0.35);
}

/**
 * The series colours a total may take: blue, green, magenta, teal and violet. The amber, coral and
 * olive ones would read as a warning over a large area of a healthy tile (T22-023).
 */
const CALM_SERIES = [0, 2, 3, 4, 6] as const;

/**
 * A series' own colour. A total has no labels, so its key says nothing and every total would share
 * one colour: it takes a colour of its panel's title instead, the same on every load. So does a
 * tile on its own, which has nothing beside it to be told apart from.
 */
function ownColour(i: LayerInput, spec: StatSpec, x: StatTile, single: boolean): string {
  if (!Number.isFinite(x.value)) return '';
  if (!single && Object.keys(x.labels).length > 0) {
    const at = seriesColourIndex(x);
    // Beside a sparkline the tile is its series; with none, a warm hue would only read as a warning.
    const calm = x.spark === null ? (CALM_SERIES[at % CALM_SERIES.length] ?? 0) : at;
    return i.colours.series[calm] ?? '';
  }
  if (spec.title === '') return i.colours.series[seriesColourIndex(x)] ?? '';
  let h = 0;
  for (const c of spec.title) h = (Math.imul(h, 31) + (c.codePointAt(0) ?? 0)) >>> 0;
  return i.colours.series[CALM_SERIES[h % CALM_SERIES.length] ?? 0] ?? '';
}

/** The value's text colour and the sparkline's colour of `x` under the spec's colour mode. */
function coloursOf(i: LayerInput, spec: StatSpec, x: StatTile, single: boolean) {
  const series = ownColour(i, spec, x, single);
  if ((spec.colourMode ?? 'value') !== 'value' || x.state === null || i.plain === true) {
    // On a state's ground the trend is drawn in that state's lighter text colour, not a second hue.
    const onState = spec.colourMode === 'background' && i.plain !== true ? x.state : null;
    return {
      text: i.colours.text,
      line: onState === null ? series : lighten(i.colours.stateText[onState], 0.15),
    };
  }
  // Problems stand out (T22-023): only watch, degraded and failing values are coloured; the
  // sparkline keeps its series colour (ADR-0022), so a state colour marks only the value.
  const text = isNonOk(x.state) ? i.colours.stateText[x.state] : i.colours.text;
  return { text, line: series };
}

/** Text in the UI sans at `font.size.sm`, quieter than the value, fitted to `room` (null: nothing fits). */
function fillSmall(
  ctx: Ctx2D,
  i: LayerInput,
  text: string,
  x: number,
  y: number,
  room: number,
  full: boolean,
): void {
  ctx.font = BAR_FONT;
  // On a tile's colour wash the muted grey would sink; the text colour, a little quieter, reads; on a
  // state's ground (`full`) at its full strength.
  ctx.fillStyle =
    i.plain === true ? i.colours.axisText : withAlpha(i.colours.text, full ? 1 : 0.82);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const fitted = ctx.measureText(text).width <= room ? text : fitText(ctx, text, room);
  if (fitted !== null) ctx.fillText(fitted, x, y);
}

/** `fillSmall`, centred in `room` from `x`. */
function centreSmall(
  ctx: Ctx2D,
  i: LayerInput,
  text: string,
  x: number,
  y: number,
  room: number,
  full: boolean,
): void {
  ctx.font = BAR_FONT;
  const at = x + Math.max(0, (room - ctx.measureText(text).width) / 2);
  fillSmall(ctx, i, text, at, y, room, full);
}

/** A tile's value in its field format (#421, ADR-0071): `—` or its no-value text when missing. */
function statValueText(spec: StatSpec, key: string, v: number): string {
  return formatField(v, formatOf(spec.fieldFormat, key, spec.unit));
}

/** The single tile (#282 Part 2a §4.4): as before, plus the state, name and delta when present. */
function drawOne(i: LayerInput, spec: StatSpec, x: StatTile, data: FrameData): LayerModel {
  const { ctx } = i;
  const plot = layoutPlot('stat', i.cssW, i.cssH, 0);
  const shown = Number.isFinite(x.value) ? x.value : null;
  const spark = sparkSeries(x);
  const sparkOn =
    spark !== null &&
    spec.graphMode !== 'none' &&
    i.cssH >= SPARK_MIN_H &&
    finiteInWindow(spark, i.window) >= 1;
  const mode = statTextMode(spec.textMode, 1);
  const ground = washOf(i, spec, x, ownColour(i, spec, x, true));
  const full = onStateGround(i, spec, x);
  if (ground !== null) {
    const all = { x: 0, y: 0, width: i.cssW, height: i.cssH };
    wash(ctx, all, ground.colour, ground.strength);
  }
  // A refresh counts the number on screen to the new one (`statMotion.ts`).
  const drawn = i.stat?.value ?? x.value;
  const c = coloursOf(i, spec, x, true);
  // The value centred, 36 % of the tile's height, over its trend or in the middle of the tile without
  // one; the DOM subline sits under it; the sparkline spans the tile under the head. Tabular figures: a counting number keeps its width.
  const main = mode === 'name' ? x.name : statValueText(spec, x.key, drawn);
  const split = mode === 'name' ? { figures: main, unit: '' } : splitValue(main);
  const glyph = isNonOk(x.state) && x.state !== null ? StateColours[x.state].glyph : null;
  // As tall as the tile allows, and never wider: a long value steps down to fit.
  let px = statValuePx(i.cssH);
  // A counting number keeps each digit in its own cell; at rest the figures space naturally.
  const counting = drawn !== x.value;
  const figuresW = (s: string): number =>
    counting ? tabularWidth(ctx, s) : ctx.measureText(s).width;
  const across = (at: number): number => {
    ctx.font = valueFont(at);
    const w = figuresW(split.figures) + (glyph === null ? 0 : ctx.measureText(`${glyph} `).width);
    if (split.unit === '') return w;
    ctx.font = unitFont(at);
    return w + ctx.measureText(` ${split.unit}`).width;
  };
  const fit = i.cssW - 2 * space['3'];
  const wide = across(px);
  if (mode !== 'name' && wide > fit && wide > 0)
    px = Math.max(font.size.md, Math.floor((px * fit) / wide));
  ctx.font = valueFont(px);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const valueY = statValueY(i.cssH, statHasTrend(spec.graphMode, data));
  const d = x.baseline === null ? null : statDelta(x.value, x.baseline, baselineOf(data)).text;
  const name = mode === 'valueAndName' && x.name !== '' ? x.name : null;
  // The delta and the name on a line of their own at the tile's foot; a tile too short for that
  // keeps them beside the value.
  const small = [d, name].filter((s) => s !== null).join(' · ');
  // With a baseline run, the room of a usual delta, before the name: nothing moves when one comes,
  // or none does (#828).
  ctx.font = BAR_FONT;
  const lead =
    d === null && spec.baselineOffset !== undefined
      ? ctx.measureText(name === null ? DELTA_ROOM : `${DELTA_ROOM} · `).width
      : 0;
  const slack =
    d === null ? 0 : Math.max(0, ctx.measureText(DELTA_ROOM).width - ctx.measureText(d).width);
  const smallW = lead + (small === '' ? 0 : ctx.measureText(small).width);
  ctx.font = valueFont(px);
  const footY = i.cssH - space['1'] - LINE_H / 2;
  const foot = footY - LINE_H / 2 >= valueY + (px * font.lineHeight.tight) / 2 + space['5'];
  // Everything is centred across the tile: the value alone, or with its text beside it.
  const shownW =
    mode === 'name'
      ? Math.min(ctx.measureText(main).width + (glyph === null ? 0 : px), fit)
      : Math.min(across(px), fit);
  ctx.font = BAR_FONT;
  const besideW =
    foot || smallW === 0 ? 0 : Math.max(0, Math.min(smallW + slack, fit - shownW - space['3']));
  ctx.font = valueFont(px);
  let at = (i.cssW - shownW - (besideW > 0 ? besideW + space['3'] : 0)) / 2;
  if (glyph !== null && x.state !== null) {
    ctx.fillStyle = glyphColour(i, spec, x, x.state);
    ctx.fillText(glyph, at, valueY);
    at += ctx.measureText(glyph).width + space['1'];
  }
  ctx.fillStyle = figuresFill(i, c.text, c.line, valueY, px);
  if (mode === 'name')
    ctx.fillText(fitText(ctx, main, i.cssW - at - space['3']) ?? main, at, valueY);
  else if (counting) fillTabular(ctx, split.figures, at, valueY);
  else ctx.fillText(split.figures, at, valueY);
  let end = at + (mode === 'name' ? ctx.measureText(main).width : figuresW(split.figures));
  if (split.unit !== '') {
    // The unit is quieter and smaller, on the figures' baseline.
    ctx.font = unitFont(px);
    ctx.fillStyle = withAlpha(c.text, full ? 1 : 0.72);
    ctx.fillText(` ${split.unit}`, end, valueY + px * 0.32 * (1 - UNIT_SHARE));
    end += ctx.measureText(` ${split.unit}`).width;
  }
  if (small !== '' && foot) {
    ctx.font = BAR_FONT;
    const w = Math.min(fit, smallW);
    fillSmall(ctx, i, small, (i.cssW - w) / 2 + lead, footY, fit - lead, full);
  } else if (small !== '' && besideW > 0) {
    // A name that doesn't fit after the delta's room starts in it; the value stays where it is.
    ctx.font = BAR_FONT;
    const off = besideW - lead >= ctx.measureText(small).width ? lead : 0;
    fillSmall(ctx, i, small, end + space['3'] + off, valueY, besideW - off, full);
  }
  const range = sparkOn
    ? drawSparkline(
        ctx,
        i.window,
        spark,
        { x: 0, y: statHead(i.cssH), width: i.cssW, height: i.cssH - statHead(i.cssH) },
        c.line,
        i.stat?.spark ?? spec.tileRange?.[x.key] ?? spec.valueRange ?? null,
        i.plain !== true,
      )
    : null;
  // T25-006: the tile's own key selected → a 2 px focus ring inside the tile.
  if (x.key !== '' && matchedKeys(i.selection, [x.key]) !== null) {
    drawFocusRing(ctx, i.colours, 0, 0, i.cssW, i.cssH);
  }
  const axis: ValueRange | null = spec.tileRange?.[x.key] ?? spec.valueRange ?? range;
  return {
    summary: frameSummary(
      'stat',
      i.window,
      plot,
      1,
      1,
      { min: shown, max: shown, last: shown },
      axis === null || !sparkOn
        ? null
        : { min: axis.min, max: axis.max, manual: spec.valueRange !== undefined },
    ),
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
    stat: { value: drawn, spark: range },
  };
}

const baselineOf = (d: FrameData) => (d.kind === 'stats' ? d.coverage.baseline : null);

/** One grid tile in `r` (see the module comment). */
function drawTile(
  i: LayerInput,
  spec: StatSpec,
  x: StatTile,
  r: PlotRect,
  n: number,
  dim: boolean,
  ring: boolean,
  data: FrameData,
  label: string,
): void {
  const { ctx } = i;
  if (r.width < 2 * PAD || r.height < 2 * PAD) return;
  ctx.save();
  if (dim) ctx.globalAlpha = i.colours.dimmed;
  roundRect(ctx, r, radius.xs);
  ctx.fillStyle = i.colours.chip;
  ctx.fill();
  ctx.save();
  roundRect(ctx, r, radius.xs);
  ctx.clip();
  const ground = washOf(i, spec, x, ownColour(i, spec, x, false));
  const full = onStateGround(i, spec, x);
  if (ground !== null) wash(ctx, r, ground.colour, ground.strength);
  const mode = statTextMode(spec.textMode, n);
  const room = r.width - 2 * PAD;
  let y = r.y + PAD;
  if (mode !== 'name') {
    centreSmall(ctx, i, label, r.x + PAD, y + LINE_H / 2, room, full);
    y += LINE_H;
  }
  const spark = sparkSeries(x);
  const d = x.baseline === null ? null : statDelta(x.value, x.baseline, baselineOf(data)).text;
  // With a baseline run every tile keeps the delta's line, its delta still out or none (#828); a
  // tile too short for both keeps its value.
  const line =
    spec.baselineOffset !== undefined && r.y + r.height - PAD - y - LINE_H >= MIN_VALUE_PX;
  const below = line ? LINE_H : 0;
  // The value fills what is left, at most the display size; a sparkline needs MIN_SPARK_PX more.
  const wantSpark =
    spark !== null && spec.graphMode !== 'none' && finiteInWindow(spark, i.window) >= 1;
  const free = r.y + r.height - PAD - y - below;
  const sparkH =
    wantSpark && free - MIN_VALUE_PX * 1.25 >= MIN_SPARK_PX
      ? Math.max(MIN_SPARK_PX, free * 0.4)
      : 0;
  const main = mode === 'name' ? x.name : statValueText(spec, x.key, x.value);
  const glyph = isNonOk(x.state) && x.state !== null ? StateColours[x.state].glyph : null;
  let px = Math.min(statValuePx(r.height), Math.floor((free - sparkH) / font.lineHeight.tight));
  ctx.font = valueFont(font.size.display);
  const at32 = ctx.measureText(glyph === null ? main : `${glyph} ${main}`).width;
  if (at32 > 0) px = Math.min(px, Math.floor((font.size.display * room) / at32));
  px = Math.max(MIN_VALUE_PX, px);
  // A name is never cut while a smaller size fits it: the scale above is measured at the display
  // size, and a size rounds, so step down until the glyph and the name fit the room.
  if (mode === 'name') {
    const whole = glyph === null ? main : `${glyph} ${main}`;
    ctx.font = valueFont(px);
    while (px > MIN_VALUE_PX && ctx.measureText(whole).width > room) {
      px -= 1;
      ctx.font = valueFont(px);
    }
  }
  const c = coloursOf(i, spec, x, false);
  // Without a trend the value (or the name) sits in the middle of what is left.
  if (sparkH === 0) y += Math.max(0, (free - px * font.lineHeight.tight) / 2);
  if (free >= MIN_VALUE_PX) {
    ctx.font = valueFont(px);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const vy = y + (px * font.lineHeight.tight) / 2;
    const whole = ctx.measureText(glyph === null ? main : `${glyph} ${main}`).width;
    let at = r.x + PAD + Math.max(0, (room - whole) / 2);
    if (glyph !== null && x.state !== null) {
      ctx.fillStyle = glyphColour(i, spec, x, x.state);
      ctx.fillText(glyph, at, vy);
      at += ctx.measureText(`${glyph} `).width;
    }
    ctx.fillStyle = figuresFill(i, c.text, c.line, vy, px);
    const fitted = mode === 'name' ? (fitText(ctx, main, r.x + r.width - PAD - at) ?? main) : main;
    if (mode === 'name') ctx.fillText(fitted, at, vy);
    else ctx.fillText(fitted, at, vy);
    y += px * font.lineHeight.tight;
    if (d !== null && line) {
      centreSmall(ctx, i, d, r.x + PAD, y + LINE_H / 2, room, full);
      y += LINE_H;
    }
  }
  if (sparkH > 0 && spark !== null) {
    drawSparkline(
      ctx,
      i.window,
      spark,
      { x: r.x, y: r.y + r.height - sparkH, width: r.width, height: sparkH },
      c.line,
      spec.tileRange?.[x.key] ?? spec.valueRange ?? null,
      i.plain !== true,
    );
  }
  ctx.restore();
  if (ring) drawFocusRing(ctx, i.colours, r.x, r.y, r.width, r.height);
  ctx.restore();
}

/** The stat layer: one tile, or the grid of a `stats` frame of several. */
export function drawStat(i: LayerInput): LayerModel {
  const spec: StatSpec =
    i.spec.kind === 'stat' ? i.spec : { kind: 'stat', title: '', unit: i.spec.unit };
  const tiles = tilesOf(i.data);
  const first = tiles[0];
  if (tiles.length <= 1 || first === undefined) return drawOne(i, spec, first ?? NO_TILE, i.data);
  const rects = statGrid(tiles.length, i.cssW, i.cssH, spec.orientation);
  const matched = matchedKeys(
    i.selection,
    tiles.map((x) => x.key),
  );
  // Names too long for their tile are cut where they still differ (`…-00`, not three `dev-pulsus…`).
  i.ctx.font = BAR_FONT;
  const labels = distinctLabels(
    (s) => i.ctx.measureText(s).width,
    tiles.map((x) => x.name),
    Math.min(...rects.map((r) => r.width)) - 2 * PAD,
  );
  tiles.forEach((x, k) => {
    const r = rects[k];
    if (r === undefined) return;
    const hit = matched?.has(x.key) === true;
    drawTile(
      i,
      spec,
      x,
      r,
      tiles.length,
      matched !== null && !hit,
      hit,
      i.data,
      labels?.[k] ?? x.name,
    );
  });
  const finite = tiles.map((x) => x.value).filter((v) => Number.isFinite(v));
  const cov = i.data.kind === 'stats' ? i.data.coverage : null;
  const summary = frameSummary(
    'stat',
    i.window,
    layoutPlot('stat', i.cssW, i.cssH, 0),
    cov?.total ?? tiles.length,
    cov?.drawn ?? tiles.length,
    {
      min: finite.length === 0 ? null : Math.min(...finite),
      max: finite.length === 0 ? null : Math.max(...finite),
      last: first.value,
    },
    spec.valueRange === undefined
      ? null
      : { min: spec.valueRange.min, max: spec.valueRange.max, manual: true },
  );
  return {
    summary: cov === null ? summary : { ...summary, coverage: cov },
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}
