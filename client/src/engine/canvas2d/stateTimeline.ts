/**
 * The state timeline in the interim Canvas 2D frame (T21-002 to T21-005, T21-009; ADR-0041). One
 * row per series (the 500-row cap, then pages of at most `perPage` rows of 16 to 28 CSS px), time
 * across. Each row's runs (`vis/transforms/stateRuns.ts`) are reduced at the plot width
 * (`reduceRow`) and drawn as marks: a health run as a solid fill in its state colour with the
 * knocked-out state glyph at its start where it fits (`stateGlyphs.ts`: owner decision 2026-11-30,
 * glyphs only where they fit, once centred on a merged narrow span of one state, never touching); a
 * category with its series colour (its pattern under "Patterns on charts"); "other (n)" in
 * `category-other` (the grid under the preference); no data and Unknown with the subtle hatch; a
 * reduction mark as a neutral half-height bar in `reduced`, with each alert run in its own colour over it.
 * Under the preference or forced colours a narrow alert run without a glyph gets a top-edge tick. Healthy runs are drawn quieter than watch, degraded and failing ones,
 * and a row with an alert run names its worst state in the label column, so breaches stand out.
 *
 * The marks are the engine's port target (T21-002): instanced rects with a pattern id (M3), the
 * glyph atlas (M9) and the axis text (M8). The draw keeps only the layout and the row marks for the
 * pick: hover, click and the keyboard all resolve through `hitTest`.
 */
import type { SeriesFrame } from '../../data/frames';
import type {
  DisplayColour,
  FrameSummary,
  HealthState,
  HoverItem,
  PlotRect,
  StateHoverEvent,
  StateSummary,
  StateTimelineSpec,
  TimeWindow,
} from '../api';
import { font, radius, size, space } from '../../styles/tokens';
import { StateColours } from '../../theme/stateColours';
import {
  categoriesOf,
  hitTest,
  healthRank,
  hitOf,
  markAt,
  newestAt,
  reduceRow,
  reductionCount,
  rowRuns,
  gapStep,
  segmentOf,
  worstIn,
  type Categories,
  type Mark,
  type Run,
} from '../../vis/transforms/stateRuns';
import { shownSeriesName } from '../../vis/legendFormat';
import { summaryFacts } from '../../vis/transforms/summaryFacts';
import { matchMapping } from '../../vis/valueMappings';
import { darken, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { drawAxes } from './draw';
import { drawEventLabels, drawEventLines, eventBandOf, layoutEventLabels } from './eventMark';
import { BAR_FONT, BOTTOM, CELLS_MIN, laneBandOf } from './layout';
import { withAlpha, type ThemeColours } from './palette';
import type { PatternTiles } from './patternTiles';
import { GLYPH_PAD, GLYPH_PX, glyphPlan, glyphState, runFits } from './stateGlyphs';
import { drawSelectionBand, matchedKeys } from './selection';
import { NONE, frameSummary } from './summary';
import { fitText } from './text';

/** The interim row cap (T21 §7, §4.4): "showing 500 of N". */
export const STATE_ROW_CAP = 500;
/** A row is never shorter (T21-003: a 6 px pattern tile always fits at rowHeight 0.5). */
export const ROW_MIN = 16;
/** Nor taller: a dense timeline, whatever the panel height. */
export const ROW_MAX = 28;
/** The widest label column, and its share of the frame. */
const LABEL_MAX = 168;
const LABEL_SHARE = 0.3;
/** The label column is dropped below this frame width. */
const LABEL_MIN_FRAME = 200;
/**
 * Healthy runs are drawn at this alpha and without a glow, so alerts stand out (not under forced
 * colours).
 */
const QUIET = 0.86;
/** A run's corners, and the narrowest run that has them (CSS px). */
const RUN_RADIUS = 4;
const ROUND_MIN = 10;
/** The glow of a run that is a problem, in its own colour. */
const GLOW_ALPHA = 0.55;
const GLOW_BLUR = 10;
/** The narrowest alert run, CSS px: on its own, and nearer than `CLOSE_PX` to another, where 2 px would fill the row. */
const ALERT_PX = 2;
const DENSE_PX = 1;
const CLOSE_PX = 8;
/** The newest run is at least this wide, where it hides nothing. */
const NEWEST_PX = 6;
/** Ticks: 1 device px wide, this tall (T21-003). */
const TICK_H = 4;
const GLYPH_FONT = (px: number): string =>
  `${String(font.weight.semibold)} ${String(px)}px ${font.family.ui}`;

/**
 * A run too narrow for its time that is drawn over the row's marks, in CSS px of the canvas (T21-003, #857): an alert
 * run of a reduction, or the newest run. The draw, the hover and a click share it.
 */
export interface Overlay {
  readonly x0: number;
  readonly x1: number;
  readonly run: Run;
  readonly mark: Mark;
}

/** One drawn row: its geometry (CSS px) and its marks at the plot width. */
export interface StateRowModel {
  readonly key: string;
  readonly name: string;
  /** The row band's top and height (the pitch). */
  readonly y: number;
  readonly pitch: number;
  readonly barY: number;
  readonly barH: number;
  readonly marks: readonly Mark[];
  /** What is drawn over the marks, the last on top (`overlays`). */
  readonly over: readonly Overlay[];
  readonly worst: HealthState | null;
}

/** What hover, click and the keyboard need of the last state timeline draw. */
export interface StatePick {
  readonly kind: 'stateTimeline';
  /** No crosshair reference: the keyboard moves mark by mark (`stateInput.ts`). */
  readonly ref: Float64Array;
  readonly rows: readonly StateRowModel[];
  readonly plot: PlotRect;
  readonly window: TimeWindow;
}

const NO_REF = new Float64Array(0);

/** Per series array and mappings: the categories (one scan of the values). */
const catCache = new WeakMap<readonly SeriesFrame[], { key: string; cats: Categories }>();

function categories(spec: StateTimelineSpec, series: readonly SeriesFrame[]): Categories {
  const key = JSON.stringify([spec.mappings, spec.unit]);
  const hit = catCache.get(series);
  if (hit?.key === key) return hit.cats;
  const cats = categoriesOf(series, spec.mappings, spec.unit);
  catCache.set(series, { key, cats });
  return cats;
}

/** Per series: its samples in an alert state (the page markers), found once per data. */
const alertCache = new WeakMap<SeriesFrame, { key: string; alerts: [number, HealthState][] }>();

/** The worst alert state of `s` in the window, by what its row draws; null when healthy (#857). */
function seriesWorst(
  s: SeriesFrame,
  spec: StateTimelineSpec,
  key: string,
  step: number,
  w: TimeWindow,
  newestMs: number | undefined,
): HealthState | null {
  let hit = alertCache.get(s);
  if (hit?.key !== key) {
    hit = { key, alerts: [] };
    for (let k = 0; k < s.values.length; k++) {
      const v = s.values[k] ?? NaN;
      const c =
        spec.mappings[matchMapping(spec.mappings, Number.isFinite(v) ? v : null) ?? -1]?.colour;
      if (c?.role === 'state' && healthRank(c.state) >= 2) hit.alerts.push([k, c.state]);
    }
    alertCache.set(s, hit);
  }
  return worstIn(s.timestamps, hit.alerts, step, w, newestMs);
}

const nameOf = (s: SeriesFrame): string => s.name ?? shownSeriesName(s.labels);

function fillOf(c: ThemeColours, colour: DisplayColour): string {
  if (colour.role === 'state') return c.state[colour.state];
  if (colour.role === 'series') return c.series[colour.index] ?? c.series[0] ?? c.text;
  return c.categoryOther;
}

function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const k = Math.max(0, Math.min(r, w / 2, h / 2));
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

/** The relative luminance of '#RRGGBB[AA]' (WCAG 2.x); 0.5 when unparsable. */
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex);
  if (m === null) return 0.5;
  const lin = (h: string | undefined): number => {
    const v = parseInt(h ?? '0', 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(m[1]) + 0.7152 * lin(m[2]) + 0.0722 * lin(m[3]);
}

/** Of `a` and `b`, the colour with more contrast on `fill`. */
function inkOn(fill: string, a: string, b: string): string {
  const f = luminance(fill);
  const ratio = (x: string): number => {
    const l = luminance(x);
    return (Math.max(f, l) + 0.05) / (Math.min(f, l) + 0.05);
  };
  return ratio(a) >= ratio(b) ? a : b;
}

/**
 * A run's body: a lit bar, its colour lifted along the top, deep along the bottom, with one bright
 * line under the top edge. A problem's glows (VL-004: deviation glows, health does not).
 */
function litRun(
  i: LayerInput,
  colour: string,
  problem: boolean,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const { ctx } = i;
  const r = w >= ROUND_MIN ? RUN_RADIUS : 0;
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, lighten(colour, 0.22));
  g.addColorStop(0.42, colour);
  g.addColorStop(1, darken(colour, 0.42));
  ctx.save();
  if (problem) {
    ctx.shadowColor = withAlpha(colour, GLOW_ALPHA);
    ctx.shadowBlur = GLOW_BLUR;
  }
  ctx.fillStyle = g;
  roundRect(ctx, x, y, w, h, r);
  ctx.fill();
  ctx.restore();
  if (w <= 2 * r + 1) return;
  ctx.fillStyle = withAlpha(lighten(colour, 0.65), 0.55);
  ctx.fillRect(x + r, y + 1, w - 2 * r, 1);
}

interface RowDraw {
  readonly i: LayerInput;
  readonly spec: StateTimelineSpec;
  readonly tiles: PatternTiles | null;
  readonly plot: PlotRect;
  readonly x: (ms: number) => number;
}

/** The overlays of a row's `marks`: its reductions' alert runs, the worst last, then the newest run (#857). */
function overlays(
  marks: readonly Mark[],
  x: (ms: number) => number,
  plot: PlotRect,
  toMs: number,
  dpr: number,
): Overlay[] {
  const right = plot.x + plot.width;
  const snap = (px: number): number => Math.max(plot.x, Math.floor(px * dpr) / dpr);
  const alerts: { x0: number; x1: number; run: Run; mark: Mark }[] = [];
  marks.forEach((mark, n) => {
    if (mark.kind === 'run') return;
    // Nothing is drawn over the start of a worse run after it.
    const next = marks[n + 1];
    const end = (r: Run): number =>
      next?.kind === 'run' && healthRank(next.run.state) > healthRank(r.state)
        ? Math.min(right, x(next.run.fromMs))
        : right;
    for (const run of mark.alerts) {
      const x0 = snap(x(run.fromMs));
      alerts.push({ x0, x1: Math.min(end(run), x(run.toMs)), run, mark });
    }
  });
  const starts = alerts.map((a) => a.x0);
  alerts.forEach((a, n) => {
    const near = Math.min(a.x0 - (starts[n - 1] ?? -Infinity), (starts[n + 1] ?? Infinity) - a.x0);
    const least = near < CLOSE_PX ? DENSE_PX : ALERT_PX;
    if (a.x1 - a.x0 >= least) return;
    a.x0 = Math.max(plot.x, Math.min(a.x0, right - least));
    a.x1 = a.x0 + least;
  });
  const mark = marks[marks.length - 1];
  const before = marks[marks.length - 2];
  if (mark?.kind !== 'run' || before === undefined || mark.run.samples === 0) return ranked(alerts);
  const own = right - Math.max(plot.x, x(mark.run.fromMs));
  if (own >= NEWEST_PX || mark.run.toMs < toMs) return ranked(alerts);
  // At most half of what it would hide: the last alert run, or the run before it.
  const kept = Math.max(
    alerts[alerts.length - 1]?.x0 ?? plot.x,
    before.kind === 'run' ? x(before.run.fromMs) : plot.x,
  );
  const x0 = snap(right - Math.max(own, ALERT_PX, Math.min(NEWEST_PX, (right - kept) / 2)));
  // One that would still lie under it more than by half stands beside it.
  for (const a of alerts) {
    if ((a.x0 + a.x1) / 2 <= x0) continue;
    const w = Math.max(DENSE_PX, Math.min(a.x1 - a.x0, ALERT_PX));
    a.x1 = x0;
    a.x0 = Math.max(plot.x, Math.min(a.x0, x0 - w));
  }
  return [...ranked(alerts), { x0, x1: right, run: mark.run, mark }];
}

const ranked = (a: readonly Overlay[]): Overlay[] =>
  [...a].sort((p, q) => healthRank(p.run.state) - healthRank(q.run.state));

function drawRun(
  d: RowDraw,
  row: StateRowModel,
  r: Run,
  from: number,
  to: number,
  last: boolean,
): void {
  const { i, plot } = d;
  const { ctx, colours: c } = i;
  const x0 = Math.max(plot.x, from);
  const x1 = Math.min(plot.x + plot.width, to);
  // A 1 px seam between adjacent runs; none after the last.
  const w = Math.max(0, x1 - x0 - (last ? 0 : 1));
  if (!(w > 0)) return;
  const quiet = !i.plain && r.state === 'ok';
  ctx.globalAlpha = quiet ? QUIET : r.noData ? 0.45 : 1;
  const fill = fillOf(c, r.colour);
  if (i.plain === true || r.noData || !/^#[0-9a-f]{6}/i.test(fill)) {
    ctx.fillStyle = fill;
    ctx.fillRect(x0, row.barY, w, row.barH);
  } else {
    const problem = r.state === 'watch' || r.state === 'degraded' || r.state === 'failing';
    litRun(i, fill, problem, x0, row.barY, w, row.barH);
  }
  ctx.globalAlpha = 1;
  const tile =
    r.pattern === 'solid' ? null : d.tiles?.get(ctx, r.pattern, c.patternInk, i.dpr ?? 1);
  if (tile !== null && tile !== undefined) {
    ctx.fillStyle = tile;
    ctx.fillRect(x0, row.barY, w, row.barH);
  }
  // The state glyph at the start of a health run (T02-003), knocked out of the fill, only where
  // it fits whole with its padding (`stateGlyphs.ts`); narrower runs get none of their own.
  let textX = x0 + space['1'];
  const gs = glyphState(r);
  if (gs !== null && runFits(w, row.barH)) {
    ctx.font = GLYPH_FONT(GLYPH_PX);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = r.noData
      ? c.stateText.unknown
      : inkOn(fillOf(c, r.colour), c.background, c.text);
    ctx.fillText(StateColours[gs].glyph, x0 + GLYPH_PAD, row.barY + row.barH / 2);
    textX = x0 + GLYPH_PAD + GLYPH_PX + space['1'];
  }
  const show = d.spec.showValues;
  if (show === 'never' || (show === 'auto' && row.barH < 14)) return;
  ctx.font = BAR_FONT;
  const room = x0 + w - textX - space['1'];
  if (room < 12) return;
  const text = ctx.measureText(r.text).width <= room ? r.text : fitText(ctx, r.text, room);
  if (text === null) return;
  // Under a pattern the text sits on a clean patch: the fill, or the background on no data.
  if (tile !== null && tile !== undefined) {
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = r.noData ? c.background : fillOf(c, r.colour);
    roundRect(ctx, textX - 2, row.barY + 2, tw + 4, Math.max(0, row.barH - 4), 2);
    ctx.fill();
  }
  // The text in whichever of the background or text colour reads better on the fill (a pattern
  // and the quiet alpha keep the fill's lightness close).
  ctx.fillStyle = r.noData ? c.text : inkOn(fillOf(c, r.colour), c.background, c.text);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, textX, row.barY + row.barH / 2);
}

function drawReduction(
  d: RowDraw,
  row: StateRowModel,
  m: Extract<Mark, { kind: 'reduction' }>,
): void {
  const { i, plot, x } = d;
  const { ctx, colours: c } = i;
  const x0 = Math.max(plot.x, x(m.facts.fromMs));
  const x1 = Math.min(plot.x + plot.width, x(m.facts.toMs));
  const w = Math.max(1 / (i.dpr ?? 1), x1 - x0);
  const h = Math.max(2, row.barH / 2);
  ctx.fillStyle = c.reduced;
  ctx.fillRect(x0, row.barY + (row.barH - h) / 2, w, h);
}

/** The row's overlays, after all of its marks, each alert with its tick under the pattern preference (T21-003). */
function drawOverlays(d: RowDraw, row: StateRowModel): void {
  const { ctx, colours: c, patterns } = d.i;
  const dpr = d.i.dpr ?? 1;
  for (const o of row.over) {
    if (o.mark.kind === 'run') drawRun(d, row, o.run, o.x0, o.x1, true);
    else {
      ctx.fillStyle = c.state[o.run.state ?? 'unknown'];
      ctx.fillRect(o.x0, row.barY, o.x1 - o.x0, row.barH);
    }
    if (patterns !== true || healthRank(o.run.state) < 2) continue;
    drawTick(ctx, c, o.run.state ?? 'unknown', (o.x0 + o.x1) / 2, row, dpr);
  }
}

/** A narrow alert run's top-edge tick, knocked out of its fill, so it is seen without colour. */
function drawTick(
  ctx: Ctx2D,
  c: ThemeColours,
  state: HealthState,
  at: number,
  row: StateRowModel,
  dpr: number,
): void {
  ctx.fillStyle = inkOn(c.state[state], c.background, c.text);
  ctx.fillRect(Math.floor(at * dpr) / dpr, row.barY, 1 / dpr, Math.min(TICK_H, row.barH / 2));
}

/**
 * A row's glyphs centred on merged narrow spans, and (patterns on) the top-edge ticks of narrow
 * alert runs without one (`stateGlyphs.ts`).
 */
function drawRowCues(d: RowDraw, row: StateRowModel): void {
  const { i, plot, x } = d;
  const { ctx, colours: c } = i;
  const dpr = i.dpr ?? 1;
  const plan = glyphPlan(
    row.marks,
    x,
    plot.x,
    plot.x + plot.width,
    row.barH,
    i.patterns === true,
    dpr,
  );
  for (const t of plan.ticks) {
    drawTick(ctx, c, t.state, t.x, row, dpr);
  }
  // Knocked out of the shared state fill, as a wide run's glyph is (no disc).
  ctx.font = GLYPH_FONT(GLYPH_PX);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const g of plan.centred) {
    ctx.fillStyle =
      g.state === 'unknown' ? c.stateText.unknown : inkOn(c.state[g.state], c.background, c.text);
    ctx.fillText(StateColours[g.state].glyph, g.x, row.barY + row.barH / 2);
  }
}

/** The label column: the row's worst alert state's glyph, then its name. */
function drawLabels(i: LayerInput, rows: readonly StateRowModel[], labelW: number): void {
  if (labelW <= 0) return;
  const { ctx, colours: c } = i;
  ctx.font = BAR_FONT;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const glyphW = font.size.sm + space['1'];
  for (const r of rows) {
    const y = r.y + r.pitch / 2;
    const x0 = space['2'];
    if (r.worst !== null) {
      ctx.font = GLYPH_FONT(font.size.xs);
      ctx.fillStyle = c.stateText[r.worst];
      ctx.fillText(StateColours[r.worst].glyph, x0, y);
      ctx.font = BAR_FONT;
    }
    const room = labelW - glyphW - space['2'];
    const text =
      ctx.measureText(r.name).width <= room ? r.name : (fitText(ctx, r.name, room) ?? '');
    ctx.fillStyle = r.worst !== null ? c.text : c.axisText;
    ctx.fillText(text, x0 + glyphW, y);
  }
}

/** The frame's layout: the label column, the plot, the alerts' band and the rows a page holds. */
function layout(i: LayerInput, names: readonly string[], perPage: number) {
  const events = eventBandOf('stateTimeline', i.events);
  let labelW = 0;
  if (i.cssW >= LABEL_MIN_FRAME && names.length > 0) {
    i.ctx.font = BAR_FONT;
    let widest = 0;
    for (const n of names) widest = Math.max(widest, i.ctx.measureText(n).width);
    const glyphW = font.size.sm + space['1'];
    labelW = Math.ceil(Math.min(LABEL_MAX, i.cssW * LABEL_SHARE, widest + glyphW + space['3']));
  }
  const x = labelW + space['2'];
  const top = space['2'] + events;
  const room = Math.max(0, i.cssH - top - BOTTOM);
  // A few rows need less than cells of any height do (#856).
  const rows = Math.max(1, Math.min(names.length, perPage));
  const band = laneBandOf(i.spec, room, Math.min(CELLS_MIN, ROW_MIN * rows));
  const avail = room - band;
  const fit = Math.max(1, Math.floor(avail / ROW_MIN));
  return { labelW, x, top, avail, band, fit, width: Math.max(0, i.cssW - x - space['2']) };
}

/** The `a11y` summary's state part and facts, with the pick, of a drawn state timeline. */
export function drawStateTimeline(
  i: LayerInput,
  spec: StateTimelineSpec,
  tiles: PatternTiles | null,
  panelId: string,
): LayerModel {
  const all = i.data.kind === 'series' ? i.data.series : [];
  const capped = all.slice(0, STATE_ROW_CAP);
  const perPage = Math.max(1, Math.min(spec.perPage, 100));
  // Names of every capped row, so the label column keeps its width from page to page.
  const names = capped.map(nameOf);
  const l = layout(i, names, perPage);
  const per = Math.max(1, Math.min(perPage, l.fit));
  const pages = Math.max(1, Math.ceil(capped.length / per));
  const page = Math.min(Math.max(0, Math.floor(spec.page ?? 0)), pages - 1);
  const here = capped.slice(page * per, page * per + per);
  const pitch = here.length === 0 ? 0 : Math.max(ROW_MIN, Math.min(ROW_MAX, l.avail / here.length));
  const plot: PlotRect = {
    x: l.x,
    y: l.top,
    width: l.width,
    height: here.length === 0 ? l.avail : Math.min(l.avail, pitch * here.length),
  };
  const w = i.window;
  const span = w.toMs - w.fromMs;
  // The newest state can be of a time after the drawn window: it stands at the window's end (`newestAt`).
  const x = (ms: number): number =>
    plot.x + ((Math.min(ms, w.toMs) - w.fromMs) / span) * plot.width;
  const newestMs = newestAt(
    i.data.kind === 'series' ? i.data.asOfMs : undefined,
    w.toMs,
    i.setToMs ?? w.toMs,
  );
  const cats = categories(spec, all);
  const step = gapStep(i.data.kind === 'series' ? i.data.stepMs : undefined, all);
  const key = JSON.stringify(spec.mappings);
  const runsOf: Run[] = [];
  const rows: StateRowModel[] = here.map((s, k) => {
    const idx = page * per + k;
    const runs =
      span > 0 ? rowRuns(panelId, s, idx, spec.mappings, step, w, spec.unit, cats, newestMs) : [];
    for (const r of runs) runsOf.push(r);
    const barH = Math.max(4, Math.round(pitch * spec.rowHeight));
    const y = plot.y + k * pitch;
    let worst: HealthState | null = null;
    for (const r of runs) if (healthRank(r.state) > healthRank(worst)) worst = r.state;
    const marks = reduceRow(panelId, runs, w, plot.width);
    return {
      key: s.key,
      name: names[idx] ?? '',
      y,
      pitch,
      barY: Math.round(y + (pitch - barH) / 2),
      barH,
      marks,
      over: span > 0 && plot.width > 0 ? overlays(marks, x, plot, w.toMs, i.dpr ?? 1) : [],
      worst: healthRank(worst) >= 2 ? worst : null,
    };
  });
  const { ctx, colours: c } = i;
  const hit = matchedKeys(
    i.selection,
    here.map((s) => s.key),
  );
  const d: RowDraw = { i, spec, tiles, plot, x };
  if (span > 0 && plot.width > 0) {
    for (const r of rows) {
      ctx.save();
      if (hit !== null && !hit.has(r.key)) ctx.globalAlpha = c.dimmed;
      // Row guides between rows, quiet; the bar's band clipped to small rounded corners.
      if (r.pitch >= 20) {
        ctx.fillStyle = c.grid;
        ctx.fillRect(plot.x, Math.round(r.y + r.pitch) - 0.5, plot.width, 0.5);
      }
      roundRect(ctx, plot.x, r.barY, plot.width, r.barH, radius.tag);
      ctx.clip();
      const alpha = ctx.globalAlpha;
      r.marks.forEach((m, n) => {
        ctx.globalAlpha = alpha;
        if (m.kind === 'run')
          drawRun(d, r, m.run, x(m.run.fromMs), x(m.run.toMs), n === r.marks.length - 1);
        else drawReduction(d, r, m);
      });
      ctx.globalAlpha = alpha;
      drawOverlays(d, r);
      ctx.globalAlpha = alpha;
      drawRowCues(d, r);
      ctx.restore();
    }
    drawSelectionBand(ctx, c, plot, w, i.selection, i.dpr ?? 1);
    if (hit !== null) {
      for (const r of rows) {
        if (!hit.has(r.key)) continue;
        ctx.strokeStyle = c.focus;
        ctx.lineWidth = 2;
        roundRect(ctx, plot.x - 1, r.barY - 1, plot.width + 2, r.barH + 2, radius.xs);
        ctx.stroke();
      }
    }
  }
  drawLabels(i, rows, l.labelW);
  drawAxes(i, plot, [], false, l.band);
  const events = layoutEventLabels(ctx, plot, w, i.events ?? []);
  drawEventLines(i, plot, events.lines);
  const eventLabels = drawEventLabels(i, events.labels);
  const red = reductionCount(rows.map((r) => r.marks));
  const pageWorst: (HealthState | null)[] = [];
  for (let p = 0; p < pages; p++) {
    let worst: HealthState | null = null;
    for (const s of capped.slice(p * per, p * per + per)) {
      const sw = seriesWorst(s, spec, key, step, w, newestMs);
      if (healthRank(sw) > healthRank(worst)) worst = sw;
    }
    pageWorst.push(worst);
  }
  const states: StateSummary = {
    total: all.length,
    capped: capped.length,
    page,
    pages,
    rows: here.length,
    reduced: red.k,
    reducedParts: red.n,
    ...(rows.some((r) =>
      r.over.some(
        (o) => healthRank(o.run.state) >= 2 && o.x1 - o.x0 > x(o.run.toMs) - x(o.run.fromMs) + 0.5,
      ),
    )
      ? { widened: true as const }
      : {}),
    vanished: all.filter((s) => s.vanished === true).length,
    pageWorst,
  };
  const byKey = new Map(here.map((s, k) => [s.key, names[page * per + k] ?? s.key]));
  const summary: FrameSummary = {
    ...frameSummary('stateTimeline', w, plot, all.length, capped.length, NONE, null),
    eventLabels,
    ...(spec.alerts === undefined ? {} : { alertBand: l.band }),
    states,
    facts: summaryFacts(spec.title, runsOf, w, (k) => byKey.get(k) ?? k),
  };
  const pick: StatePick = { kind: 'stateTimeline', ref: NO_REF, rows, plot, window: w };
  return { summary, pick, labelW: l.labelW, valueDomain: null, bandHeld: false };
}

/** The row under `y`, or −1. */
export function rowAt(pick: StatePick, y: number): number {
  const first = pick.rows[0];
  if (first === undefined || !(first.pitch > 0)) return -1;
  const k = Math.floor((y - first.y) / first.pitch);
  return k >= 0 && k < pick.rows.length ? k : -1;
}

/** The instant at `xCss` over the drawn window (T21-005 hit-test). */
export function atMsOf(pick: StatePick, xCss: number): number {
  const { plot, window: w } = pick;
  return w.fromMs + ((xCss - plot.x) * (w.toMs - w.fromMs)) / plot.width;
}

/** The segment of row `k` at `atMs`, or null outside its coverage. */
export function segmentAt(
  pick: StatePick,
  k: number,
  atMs: number,
): Extract<HoverItem, { kind: 'segment' }> | null {
  const row = pick.rows[k];
  if (row === undefined) return null;
  const h = hitTest(row.marks, atMs);
  const mark = row.marks[markAt(row.marks, atMs)];
  return h === null || mark === undefined ? null : segmentOf(row.key, atMs, h, mark);
}

/** The segment of `run` (default the first) of mark `m` in row `k`, at `atMs` or the nearest time it has. */
export function segmentIn(
  pick: StatePick,
  k: number,
  m: Mark,
  atMs: number,
  run: Run | undefined = m.kind === 'run' ? m.run : m.runs[0],
): Extract<HoverItem, { kind: 'segment' }> | null {
  const h = run === undefined ? null : hitOf(m, run, atMs);
  return h === null ? null : segmentOf(pick.rows[k]?.key ?? '', atMs, h, m);
}

/** The pointer's segment as a hover (T21 §4.2), or null off the rows or coverage. */
export function stateHoverAt(
  pick: StatePick,
  p: { readonly x: number; readonly y: number },
): StateHoverEvent | null {
  const { plot } = pick;
  if (p.x < plot.x || p.x >= plot.x + plot.width) return null;
  const k = rowAt(pick, p.y);
  if (k < 0) return null;
  const atMs = atMsOf(pick, p.x);
  // What is on top there, with its own time (#857).
  const o = pick.rows[k]?.over.findLast((q) => p.x >= q.x0 && p.x < q.x1);
  const item = o === undefined ? segmentAt(pick, k, atMs) : segmentIn(pick, k, o.mark, atMs, o.run);
  return item === null
    ? null
    : {
        source: 'pointer',
        tMs: Math.min(item.atMs, pick.window.toMs),
        xCss: p.x,
        yCss: p.y,
        rows: [],
        item,
      };
}

/** The x extent (CSS px) of mark `m` of a row, clipped to the plot. */
export function markBox(pick: StatePick, row: StateRowModel, m: Mark): { x0: number; x1: number } {
  const newest = row.over[row.over.length - 1];
  if (m.kind === 'run' && newest?.mark === m) return newest;
  const { plot, window: w } = pick;
  const from = m.kind === 'run' ? m.run.fromMs : m.facts.fromMs;
  const to = m.kind === 'run' ? m.run.toMs : m.facts.toMs;
  const x = (ms: number): number => plot.x + ((ms - w.fromMs) / (w.toMs - w.fromMs)) * plot.width;
  return { x0: Math.max(plot.x, x(from)), x1: Math.min(plot.x + plot.width, x(to)) };
}

/**
 * The overlay: the hovered mark's outline and the crosshair (pointer), or the focused mark's 2 px
 * focus ring (keyboard), then the brush band.
 */
export function drawStateOverlay(
  ctx: Ctx2D,
  pick: StatePick,
  c: ThemeColours,
  hover: StateHoverEvent | null,
  brush: { x0: number; x: number } | null,
): void {
  const { plot } = pick;
  if (hover !== null) {
    const k = pick.rows.findIndex(
      (r) => r.key === hover.item.key && hover.yCss >= r.y && hover.yCss < r.y + r.pitch,
    );
    const row = pick.rows[k >= 0 ? k : pick.rows.findIndex((r) => r.key === hover.item.key)];
    const mark = row?.marks.find(
      (m) => (m.kind === 'run' ? m.run : m.facts).runId === hover.item.displayed.runId,
    );
    if (hover.source === 'pointer') {
      ctx.fillStyle = c.crosshair;
      ctx.fillRect(Math.round(hover.xCss), plot.y, 1, plot.height);
    }
    if (row !== undefined && mark !== undefined) {
      const b = markBox(pick, row, mark);
      const keyboard = hover.source === 'keyboard';
      ctx.strokeStyle = keyboard ? c.focus : c.text;
      ctx.lineWidth = keyboard ? 2 : size['chart-line'];
      const o = keyboard ? 1.5 : 0.5;
      roundRect(ctx, b.x0 - o, row.barY - o, Math.max(1, b.x1 - b.x0) + 2 * o, row.barH + 2 * o, 2);
      ctx.stroke();
    }
  }
  if (brush !== null) {
    ctx.fillStyle = c.brush;
    ctx.fillRect(Math.min(brush.x0, brush.x), plot.y, Math.abs(brush.x - brush.x0), plot.height);
  }
}
