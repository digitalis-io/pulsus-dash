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
 * **A grid** (`statLayout`): each tile on a `surface-2` card of `radius-xs`, its name (T22-004), its
 * value fitted to the tile, the delta (T22-012) and, with room, its sparkline. Text never touches a
 * tile's edge: tiles too small for name and value show the value, and where that has no room either
 * the grid is a wall of cells (`statLayout`, `drawWall`); the DOM button over each has both. The text of a value mapping, which can be long, keeps
 * further from the edges, and isn't there when a cut would leave nothing to read (`cutMapped`). Colour (`statGround.ts`): figures and trend shine in the tile's own hue, its state's or
 * its series'; under `background` that colour fills the tile; `none` leaves the figures in the text
 * colour. Every non-OK tile draws its glyph before the value (VIZ-067, T22-023), and state colours
 * come only from `StateColours` (T02-004). A selection dims the tiles it does not hold (T25-006) and rings the
 * ones it does.
 */
import { font, radius, size, space } from '../../styles/tokens';
import { type FrameData, type SeriesFrame, type StatTile } from '../../data/frames';
import { t } from '../../i18n/t';
import { formatField, formatOf, mappedText } from '../../vis/fieldFormat';
import { isUnjudged, plainFormat } from '../../vis/mappedLooks';
import { glyphState, StateColours, type State } from '../../theme/stateColours';
import { statDelta } from '../../vis/statDelta';
import type { FieldFormat, PlotRect, StatSpec, ValueRange } from '../api';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { BAR_FONT, layoutPlot, SPARK_MIN_H, statHead, statValuePx, statValueY } from './layout';
import { withAlpha } from './palette';
import { drawFocusRing, matchedKeys } from './selection';
import { drawSparkline, finiteInWindow } from './sparkline';
import { groundOf, lightOf, tilesOf, type Ground } from './statGround';
import {
  LOW_PAD,
  MIN_VALUE_PX,
  formatsOf,
  NAME_LINE as LINE_H,
  reservedTexts,
  shorterValueTexts,
  smallValueText,
  statHasTrend,
  statLayout,
  statTextMode,
  TILE_PAD as PAD,
} from './statLayout';
import { splitValue } from './gauge';
import { frameSummary } from './summary';
import { fillTabular, tabularWidth } from './tabular';
import { distinctLabels, fitText } from './text';

/** A grid tile draws its sparkline only with at least this much height under its text. */
const MIN_SPARK_PX = size['chart-sparkline'] / 2;
/** The room on each side of a mapping's text in a grid tile, where the tile is high enough for a name; a low one has `PAD`. */
const MAPPED_PAD = space['3'];
/** The most room that the text of a mapping keeps beside its name. */
const BESIDE_MAPPED = 80;
/** A low tile's gap between glyph and value: a thin space. */
const LOW_GAP = '\u2009';
/** A cut name says something with this many characters; one cut where the names differ, with fewer. */
const MIN_CUT = 6;
const MIN_DISTINCT = 3;

/**
 * What the tiles of a grid show, the same in all: `stack` name over value; `beside` both on one line;
 * `one` the value alone (or, in name mode, the name); `short` the value alone in its short form
 * (`smallValueText`).
 */
type TileText = 'stack' | 'beside' | 'one' | 'short';

const valueFont = (px: number): string =>
  `${String(font.weight.bold)} ${String(px)}px ${font.family.ui}`;

/** The unit's size against the figures'. */
const UNIT_SHARE = 0.55;
const unitFont = (px: number): string =>
  `${String(font.weight.medium)} ${String(px * UNIT_SHARE)}px ${font.family.ui}`;

/** A delta of the usual length (`statDelta`): the room a tile with a baseline run keeps for one. */
const DELTA_ROOM = '▲ 88.8 %';

/** A tile's value and its baseline as text have no change between them in the format of its field (T28-005). */
const deltaOf = (spec: StatSpec, x: StatTile, d: FrameData): string | null =>
  x.baseline === null
    ? null
    : statDelta(x.value, x.baseline, baselineOf(d), formatOf(spec.fieldFormat, x.key, spec.unit))
        .text;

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

/** The trend's area at its top: rich on the plain card, a veil on a ground, so the colour stays. */
const CARD_AREA = 0.75;
const GROUND_AREA = 0.36;

/**
 * A tile's lit ground: solid at the head, where the board's panel header joins it, a neighbouring
 * hue at the foot, and a brighter light in the far corner that never reaches the head.
 */
function drawGround(ctx: Ctx2D, r: PlotRect, ground: Ground): void {
  const g = ctx.createLinearGradient(0, r.y, 0, r.y + r.height);
  g.addColorStop(0, ground.colour);
  g.addColorStop(0.3, ground.colour);
  g.addColorStop(1, ground.foot);
  ctx.fillStyle = g;
  ctx.fillRect(r.x, r.y, r.width, r.height);
  const x = r.x + r.width;
  const y = r.y + r.height;
  const glow = ctx.createRadialGradient(x, y, 0, x, y, r.height);
  glow.addColorStop(0, withAlpha(ground.light, 0.26));
  glow.addColorStop(1, withAlpha(ground.light, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(r.x, r.y, r.width, r.height);
}

/**
 * The colours of `x`: on a ground its text for everything; on the plain card the tile's own light for
 * the figures and the trend. Under forced colours, without a value, and with `none` the figures are
 * in the text colour.
 */
function coloursOf(i: LayerInput, spec: StatSpec, x: StatTile, single: boolean) {
  const ground = i.plain === true ? null : groundOf(i.colours, spec, x, single);
  if (ground !== null) return { ground, text: ground.text, line: ground.text };
  if (isUnjudged(x)) return { ground, text: i.colours.text, line: i.colours.axisText };
  const light = lightOf(i.colours, spec, x, single);
  const lit = i.plain !== true && spec.colourMode !== 'none' && light !== '';
  return { ground, text: lit ? light : i.colours.text, line: light };
}

/** Text in the UI sans at `font.size.sm`, quieter than the value, fitted to `room` (null: nothing fits). */
function fillSmall(
  ctx: Ctx2D,
  i: LayerInput,
  text: string,
  x: number,
  y: number,
  room: number,
  on: string | null,
): void {
  ctx.font = BAR_FONT;
  // On a solid ground (`on`, its text colour) the muted grey would sink.
  ctx.fillStyle = on ?? i.colours.axisText;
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
  on: string | null,
): void {
  ctx.font = BAR_FONT;
  const at = x + Math.max(0, (room - ctx.measureText(text).width) / 2);
  fillSmall(ctx, i, text, at, y, room, on);
}

/** A tile's value in its field format (#421, ADR-0071): `—` or its no-value text when missing. */
function statValueText(spec: StatSpec, key: string, v: number): string {
  return formatField(v, formatOf(spec.fieldFormat, key, spec.unit));
}

/** The text that a value mapping gives tile `x` (T28-005): cut like a name, never split into figures and unit; null: none. */
const mappedOf = (spec: StatSpec, x: StatTile): string | null =>
  mappedText(x.value, formatOf(spec.fieldFormat, x.key, spec.unit));

/** `text` as far as it goes in `room`, at the least "…". */
const cutTo = (ctx: Ctx2D, text: string, room: number): string =>
  ctx.measureText(text).width <= room ? text : (fitText(ctx, text, room) ?? '…');

/** `text` in a tile's `room`: whole, or cut with at least `MIN_DISTINCT` of its characters, else ''. */
function cutMapped(ctx: Ctx2D, text: string, room: number): string {
  const cut = cutTo(ctx, text, room);
  return cut === text || Array.from(cut.replaceAll('…', '')).length >= MIN_DISTINCT ? cut : '';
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
  const c = coloursOf(i, spec, x, true);
  const on = c.ground?.text ?? null;
  if (c.ground !== null) drawGround(ctx, { x: 0, y: 0, width: i.cssW, height: i.cssH }, c.ground);
  // A refresh counts the number on screen to the new one (`statMotion.ts`).
  const drawn = i.stat?.value ?? x.value;
  // The value centred, 36 % of the tile's height, over its trend or in the middle of the tile without
  // one; the DOM subline sits under it; the sparkline spans the tile under the head. Tabular figures: a counting number keeps its width.
  const mapped = mode === 'name' ? null : mappedOf(spec, x);
  // A number on its way to another is none of the values that are mapped.
  const plain = plainFormat(formatOf(spec.fieldFormat, x.key, spec.unit));
  const value = drawn === x.value ? statValueText(spec, x.key, drawn) : formatField(drawn, plain);
  const main = mode === 'name' ? x.name : (mapped ?? value);
  let split = mode === 'name' || mapped !== null ? { figures: main, unit: '' } : splitValue(main);
  const state = glyphState(x);
  const glyph = state === null ? null : StateColours[state].glyph;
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
  if (mapped !== null && across(px) > fit) {
    ctx.font = valueFont(px);
    const beside = glyph === null ? 0 : ctx.measureText(`${glyph} `).width;
    split = { figures: cutMapped(ctx, mapped, fit - beside), unit: '' };
  }
  ctx.font = valueFont(px);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const valueY = statValueY(i.cssH, statHasTrend(spec.graphMode, data));
  const d = deltaOf(spec, x, data);
  const name =
    mode === 'valueAndName' && x.name !== '' && x.name !== t('series.noLabels') ? x.name : null;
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
  if (glyph !== null && state !== null) {
    ctx.fillStyle = i.plain === true ? i.colours.stateText[state] : c.text;
    ctx.fillText(glyph, at, valueY);
    at += ctx.measureText(glyph).width + space['1'];
  }
  ctx.fillStyle = c.text;
  if (mode === 'name')
    ctx.fillText(fitText(ctx, main, i.cssW - at - space['3']) ?? main, at, valueY);
  else if (counting) fillTabular(ctx, split.figures, at, valueY);
  else ctx.fillText(split.figures, at, valueY);
  let end = at + (mode === 'name' ? ctx.measureText(main).width : figuresW(split.figures));
  if (split.unit !== '') {
    // The unit is quieter and smaller, on the figures' baseline.
    ctx.font = unitFont(px);
    ctx.fillStyle = withAlpha(c.text, on !== null ? 0.9 : 0.72);
    ctx.fillText(` ${split.unit}`, end, valueY + px * 0.32 * (1 - UNIT_SHARE));
    end += ctx.measureText(` ${split.unit}`).width;
  }
  if (small !== '' && foot) {
    ctx.font = BAR_FONT;
    const w = Math.min(fit, smallW);
    fillSmall(ctx, i, small, (i.cssW - w) / 2 + lead, footY, fit - lead, on);
  } else if (small !== '' && besideW > 0) {
    // A name that doesn't fit after the delta's room starts in it; the value stays where it is.
    ctx.font = BAR_FONT;
    const off = besideW - lead >= ctx.measureText(small).width ? lead : 0;
    fillSmall(ctx, i, small, end + space['3'] + off, valueY, besideW - off, on);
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
        on === null ? CARD_AREA : GROUND_AREA,
        small !== '' && foot ? footY - LINE_H / 2 - space['1'] : Infinity,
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

/** The width of the widest of `texts` in the context's font. */
const widestOf = (ctx: Ctx2D, texts: readonly string[]): number =>
  Math.max(0, ...texts.map((x) => ctx.measureText(x).width));

/**
 * The text of every tile of the grid (`w` × `h`: the smallest tile), by the room that the layout reserved for its values
 * (`reservedTexts`), not by the values: a refresh takes no name away and brings none.
 */
function tileText(
  ctx: Ctx2D,
  spec: StatSpec,
  tiles: readonly { readonly name: string; readonly label: string }[],
  o: {
    readonly distinct: boolean;
    readonly named: boolean;
    readonly formats: ReadonlySet<FieldFormat>;
    readonly w: number;
    readonly h: number;
  },
): TileText {
  const { w, h } = o;
  if (spec.textMode === 'name') return 'one';
  const useful = (name: string, shown: string | null, least: number): boolean =>
    shown === name || (shown !== null && Array.from(shown.replaceAll('…', '')).length >= least);
  ctx.font = BAR_FONT;
  const name = widestOf(
    ctx,
    tiles.map((x) => x.name),
  );
  const named = tiles.every((x) =>
    o.distinct
      ? useful(x.name, x.label, MIN_DISTINCT)
      : useful(x.name, fitText(ctx, x.label, w - 2 * PAD), MIN_CUT),
  );
  if (o.named && named) return 'stack';
  ctx.font = valueFont(MIN_VALUE_PX);
  const full = widestOf(
    ctx,
    [...o.formats].flatMap((f) => [
      reservedTexts(f).full,
      // A mapping's long text is cut, so it asks for no more than a number.
      ...(f.mappings ?? []).map((m) => cutTo(ctx, m.text ?? '', BESIDE_MAPPED)),
    ]),
  );
  if (h < 2 * PAD + LINE_H + MIN_VALUE_PX) {
    const glyph = ctx.measureText('◐ ').width;
    if (name + PAD + glyph + full <= w - 2 * PAD) return 'beside';
  }
  return full <= w - 2 * LOW_PAD ? 'one' : 'short';
}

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
  text: TileText,
): void {
  const { ctx } = i;
  ctx.save();
  if (dim) ctx.globalAlpha = i.colours.dimmed;
  roundRect(ctx, r, radius.xs);
  ctx.fillStyle = i.colours.chip;
  ctx.fill();
  ctx.save();
  roundRect(ctx, r, radius.xs);
  ctx.clip();
  const c = coloursOf(i, spec, x, false);
  const on = c.ground?.text ?? null;
  if (c.ground !== null) drawGround(ctx, r, c.ground);
  const mode = statTextMode(spec.textMode, n);
  const low = r.height < 2 * PAD + LINE_H + MIN_VALUE_PX;
  const padX = (text === 'one' || text === 'short') && mode !== 'name' ? LOW_PAD : PAD;
  const padY = low ? Math.min(PAD, Math.max(LOW_PAD, (r.height - LINE_H) / 2)) : PAD;
  const room = r.width - 2 * padX;
  let y = r.y + padY;
  if (text === 'stack') {
    centreSmall(ctx, i, label, r.x + PAD, y + LINE_H / 2, room, on);
    y += LINE_H;
  }
  const spark = sparkSeries(x);
  const d = deltaOf(spec, x, data);
  // With a baseline run every tile keeps the delta's line, its delta still out or none (#828); a
  // tile too short for both keeps its value.
  const line =
    spec.baselineOffset !== undefined && r.y + r.height - PAD - y - LINE_H >= MIN_VALUE_PX;
  const below = line ? LINE_H : 0;
  // The value fills what is left, at most the display size; a sparkline needs MIN_SPARK_PX more.
  const wantSpark =
    spark !== null && spec.graphMode !== 'none' && finiteInWindow(spark, i.window) >= 1;
  const free = r.y + r.height - padY - y - below;
  const sparkH =
    wantSpark && free - MIN_VALUE_PX * 1.25 >= MIN_SPARK_PX
      ? Math.max(MIN_SPARK_PX, free * 0.4)
      : 0;
  const state = glyphState(x);
  const glyph = state === null ? null : StateColours[state].glyph;
  const mapped = mode === 'name' ? null : mappedOf(spec, x);
  let gap = low ? LOW_GAP : ' ';
  let near = padX;
  let main =
    mode === 'name'
      ? x.name
      : (text === 'short' ? smallValueText : statValueText)(spec, x.key, x.value);
  ctx.font = valueFont(MIN_VALUE_PX);
  if (mode !== 'name' && mapped === null) {
    // Beside its glyph, or with more digits than usual, a value can be too wide where the others fit: then a shorter
    // one, else the glyph alone. Under its name it first comes as near to the edges as a value alone does.
    const forms = !Number.isFinite(x.value)
      ? [main]
      : [main, smallValueText(spec, x.key, x.value), ...shorterValueTexts(spec, x.key, x.value)];
    const fitting = (across: number): string | undefined => {
      const before = glyph === null ? '' : `${glyph}${gap}`;
      return forms.find((v) => ctx.measureText(`${before}${v}`).width <= across);
    };
    let fit = fitting(room);
    if (fit !== main && near > LOW_PAD) {
      const usual = gap;
      gap = LOW_GAP;
      const closer = fitting(r.width - 2 * LOW_PAD);
      if (closer === main || fit === undefined) [near, fit] = [LOW_PAD, closer];
      else gap = usual;
    }
    // Alone in its tile a value has a name's distance from the edges too, where it has room for it.
    if (near === LOW_PAD && text !== 'stack' && fitting(r.width - 2 * PAD) === main) near = PAD;
    // The text of a missing value is cut like a mapping's.
    main = fit ?? (Number.isNaN(x.value) ? cutMapped(ctx, main, r.width - 2 * near) : '');
  }
  // Beside its name a value has the name's own distance.
  let side = mapped === null || text === 'beside' ? near : low ? PAD : MAPPED_PAD;
  let wide = r.width - 2 * side;
  let px = Math.min(statValuePx(r.height), Math.floor((free - sparkH) / font.lineHeight.tight));
  ctx.font = valueFont(font.size.display);
  let written = glyph === null ? main : main === '' ? glyph : `${glyph}${gap}${main}`;
  const at32 = ctx.measureText(written).width;
  if (at32 > 0) px = Math.min(px, Math.floor((font.size.display * wide) / at32));
  px = Math.max(MIN_VALUE_PX, px);
  // A name, and a mapping's text, is never cut while a smaller size fits it: the scale above is measured at the display
  // size, and a size rounds, so step down until the glyph and the name fit the room.
  if (mode === 'name' || mapped !== null) {
    ctx.font = valueFont(px);
    while (px > MIN_VALUE_PX && ctx.measureText(written).width > wide) {
      px -= 1;
      ctx.font = valueFont(px);
    }
  }
  if (mapped !== null && ctx.measureText(written).width > wide) {
    const beside = glyph === null ? 0 : ctx.measureText(`${glyph}${gap}`).width;
    const whole = r.width - 2 * PAD;
    main = cutMapped(ctx, mapped, wide - beside);
    if (main === '' && ctx.measureText(written).width <= whole) {
      // Whole at a name's distance, before a short text goes.
      main = mapped;
      side = PAD;
      wide = whole;
    }
    written = glyph === null ? main : main === '' ? glyph : `${glyph}${gap}${main}`;
  }
  if (text === 'beside') px = MIN_VALUE_PX;
  // Without a trend the value (or the name) sits in the middle of what is left.
  const over = (free - px * font.lineHeight.tight) / 2;
  if (sparkH === 0) y += low ? over : Math.max(0, over);
  if (free >= MIN_VALUE_PX && written !== '') {
    ctx.font = valueFont(px);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const vy = y + (px * font.lineHeight.tight) / 2;
    const whole = ctx.measureText(written).width;
    // Beside its name the value ends at the tile's right edge, so that the values stand in a column.
    let at = r.x + side + Math.max(0, text === 'beside' ? wide - whole : (wide - whole) / 2);
    if (text === 'beside') {
      fillSmall(ctx, i, x.name, r.x + PAD, r.y + r.height / 2, room - whole - PAD, on);
      ctx.font = valueFont(px);
    }
    if (glyph !== null && state !== null) {
      ctx.fillStyle = i.plain === true ? i.colours.stateText[state] : c.text;
      ctx.fillText(glyph, at, vy);
      at += ctx.measureText(`${glyph}${gap}`).width;
    }
    ctx.fillStyle = c.text;
    const fitted = mode === 'name' ? (fitText(ctx, main, r.x + r.width - PAD - at) ?? '') : main;
    if (fitted !== '') ctx.fillText(fitted, at, vy);
    y += px * font.lineHeight.tight;
    if (d !== null && line) {
      centreSmall(ctx, i, d, r.x + PAD, y + LINE_H / 2, room, on);
      y += LINE_H;
    }
  }
  // No text at all: the tile is a cell, never blank.
  if (written === '' && text !== 'stack') fillCell(i, spec, x, r);
  if (sparkH > 0 && spark !== null) {
    drawSparkline(
      ctx,
      i.window,
      spark,
      { x: r.x, y: r.y + r.height - sparkH, width: r.width, height: sparkH },
      c.line,
      spec.tileRange?.[x.key] ?? spec.valueRange ?? null,
      i.plain !== true,
      on === null ? CARD_AREA : GROUND_AREA,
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
  const { step, named, rects } = statLayout(spec, tiles, i.cssW, i.cssH);
  const matched = matchedKeys(
    i.selection,
    tiles.map((x) => x.key),
  );
  if (step === 'wall') drawWall(i, spec, tiles, rects, matched);
  else drawTiles(i, spec, tiles, rects, matched, named);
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

/** The grid of `tiles` in `rects`, with their texts. */
function drawTiles(
  i: LayerInput,
  spec: StatSpec,
  tiles: readonly StatTile[],
  rects: readonly PlotRect[],
  matched: ReadonlySet<string> | null,
  named: boolean,
): void {
  // Names too long for their tile are cut where they still differ (`…-00`, not three `dev-pulsus…`).
  i.ctx.font = BAR_FONT;
  const w = Math.min(...rects.map((r) => r.width));
  const labels = distinctLabels(
    (s) => i.ctx.measureText(s).width,
    tiles.map((x) => x.name),
    w - 2 * PAD,
  );
  const text = tileText(
    i.ctx,
    spec,
    tiles.map((x, k) => ({ name: x.name, label: labels?.[k] ?? x.name })),
    {
      distinct: labels !== null,
      named,
      formats: formatsOf(spec, tiles),
      w,
      h: Math.min(...rects.map((r) => r.height)),
    },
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
      text,
    );
  });
}

/** The least side of a cell that holds a glyph, a mark of its state's own shape, and a dot for any problem. */
const GLYPH_CELL = 11;
const MARK_CELL = 6;
const DOT_CELL = 4;

/** Whether a cell has its own or its state's colour: not under forced colours, nor in `none`, but for a problem. */
const isColoured = (i: LayerInput, spec: StatSpec, x: StatTile): boolean =>
  i.plain !== true && (spec.colourMode !== 'none' || glyphState(x) !== null);

/**
 * A cell in `r`: its state's colour, or its own; a neutral where it has neither; a mere edge without a value. Under forced
 * colours a problem's is inked.
 */
function fillCell(i: LayerInput, spec: StatSpec, x: StatTile, r: PlotRect): Ground | null {
  const { ctx } = i;
  const state = glyphState(x);
  const g = isColoured(i, spec, x)
    ? groundOf(i.colours, { ...spec, colourMode: 'background' }, x, false)
    : null;
  const least = Math.min(r.width, r.height);
  roundRect(ctx, r, Math.min(radius.xs, least / 4));
  const valued = Number.isFinite(x.value) || state !== null;
  ctx.fillStyle =
    g?.colour ??
    (i.plain === true && state !== null
      ? i.colours.stateText[state]
      : valued
        ? i.colours.neutral
        : i.colours.chip);
  ctx.fill();
  if (!valued && g === null && least >= 3) {
    // Inside the cell, so that it is as large as the others.
    const edge = { x: r.x + 0.5, y: r.y + 0.5, width: r.width - 1, height: r.height - 1 };
    roundRect(ctx, edge, Math.min(radius.xs, least / 4));
    ctx.strokeStyle = i.colours.neutral;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  return g;
}

/**
 * The mark of a problem in a cell too small for its glyph, after the glyph's form: failing a square, degraded a ring, watch
 * the left half, unknown a bar. Of whole px, in the middle; in a cell under `MARK_CELL` a dot for any of them.
 */
function drawMark(ctx: Ctx2D, state: State, r: PlotRect): void {
  const least = Math.min(r.width, r.height);
  // Failing is the smallest: a full square is the heaviest, and its cell keeps its red.
  const share = state === 'failing' ? 0.4 : 0.6;
  const size = least >= MARK_CELL ? Math.round(least * share) : 2;
  // As even or odd as the side it is centred in, so that its edges are sharp.
  const side = (extent: number): number => size + ((extent - size) % 2 === 0 ? 0 : 1);
  const [w, h] = [side(r.width), side(r.height)];
  const [x, y] = [r.x + (r.width - w) / 2, r.y + (r.height - h) / 2];
  if (least < MARK_CELL || state === 'failing') ctx.fillRect(x, y, w, h);
  else if (state === 'watch') ctx.fillRect(x, y, Math.floor(w / 2), h);
  else if (state === 'unknown') {
    const bar = h % 2 === 0 ? 2 : 1;
    ctx.fillRect(x, y + (h - bar) / 2, w, bar);
  } else {
    ctx.fillRect(x, y, w, 1);
    ctx.fillRect(x, y + h - 1, w, 1);
    ctx.fillRect(x, y + 1, 1, h - 2);
    ctx.fillRect(x + w - 1, y + 1, 1, h - 2);
  }
}

/**
 * A wall (T22-004, ADR-0097): each series a cell in its state's colour, its own, or the neutral. A problem has its glyph where
 * there is room, else a mark of its state's shape, so that it isn't told by its colour alone; its text is with its button.
 */
function drawWall(
  i: LayerInput,
  spec: StatSpec,
  tiles: readonly StatTile[],
  rects: readonly PlotRect[],
  matched: ReadonlySet<string> | null,
): void {
  const { ctx } = i;
  tiles.forEach((x, k) => {
    const r = rects[k];
    if (r === undefined) return;
    const state = glyphState(x);
    const hit = matched?.has(x.key) === true;
    ctx.save();
    if (matched !== null && !hit) ctx.globalAlpha = i.colours.dimmed;
    const g = fillCell(i, spec, x, r);
    const least = Math.min(r.width, r.height);
    if (state !== null && least >= DOT_CELL) {
      ctx.fillStyle = g?.text ?? i.colours.background;
      if (least >= GLYPH_CELL) {
        ctx.font = valueFont(Math.min(font.size.md, least - 3));
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const { glyph } = StateColours[state];
        const at = r.x + (r.width - ctx.measureText(glyph).width) / 2;
        ctx.fillText(glyph, at, r.y + r.height / 2);
      } else drawMark(ctx, state, r);
    }
    if (hit) drawFocusRing(ctx, i.colours, r.x, r.y, r.width, r.height);
    ctx.restore();
  });
}
