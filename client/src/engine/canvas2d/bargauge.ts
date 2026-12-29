/**
 * The Canvas 2D bar gauge (ADR-0047; T22-028 to T22-030, T22-023): one row (horizontal) or column
 * (vertical) per `categories` row in data order, laid out by `gaugeLayout`, every one on the spec's
 * shared scale, or its own (#565, `tileSpec`). Each row has its name, its track (the headroom up to max, `surface-2`), its fill
 * from the scale start to the value, a 1 px tick per threshold step, and its value in the mono face
 * with the state glyph before it when the row is not OK.
 *
 * Modes: `basic` fills in the row's state colour, else its series colour (T22-004); `gradient`
 * ramps through the steps' colours, or the value ramp's, along the value axis (the ramp spans the whole track, so a
 * colour always means the same value), else the series colour from 70 % to full alpha; `lcd` draws
 * 4 px segments with 2 px gaps, each lit one in the state of its own scale position (`lcdStates`),
 * each unlit one in the track colour. A row by value (`rampedBar`, T28-004) has its value's colour in the one
 * ramp (T30-002) in place of its series', and an LCD segment its place's. Forced colours draw flat fills, the glyphs and a `CanvasText`
 * outline on the track.
 *
 * Horizontal rows scroll on the frame's camera (`LayerInput.gauge`): only the rows in the viewport
 * are drawn (2 000 at most, T22-029), and a scrollbar thumb shows where the view is. The pick model
 * is the bar chart's (`BarPick`): one band per drawn row in content coordinates, so the bar chart's
 * input (`BarInput`) gives the gauge its `mark`, `pick`, keys and brush (ADR-0047); its `scroll`
 * maps the bands to the view and brings a focused row into it.
 */
import { radius, space } from '../../styles/tokens';
import { glyphState, StateColours } from '../../theme/stateColours';
import { lutColour } from '../../vis/colourBy';
import { stateOf, type Thresholds } from '../../vis/thresholds';
import type {
  BargaugeSpec,
  CategoryRow,
  Coverage,
  FrameSummary,
  PlotRect,
  ValueRange,
} from '../api';
import type { BarHit, BarPick, BarScroll } from './barchart';
import { darken, grooveFill, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { tileSpec } from './gaugeTiles';
import {
  gaugeLayout,
  gaugeValueIn,
  GAUGE_VALUE_FONT,
  LCD_GAP,
  LCD_SEGMENT,
  lcdCount,
  lcdValue,
  mappedRoom,
  monoWidth,
  rowWhy,
  SCROLLBAR,
  specThresholds,
  WHY_GAP,
  type GaugeLayout,
} from './gaugeLayout';
import { BAR_FONT } from './layout';
import { withAlpha, type ThemeColours } from './palette';
import { rampedBar, seriesColourIndex } from './seriesColour';
import { drawFocusRing, matchedKeys } from './selection';
import { frameSummary } from './summary';

const NO_REF = new Float64Array(0);
/** The track's and the fill's corner radius: small (the dense look). */
const TRACK_RADIUS = radius.tag;
/** Half the width of the gradient's ramp between two steps' colours, as a share of the track. */
const RAMP = 0.04;
/** The fill's start alpha of a gradient without thresholds (T22-030: 70 % to full). */
const PLAIN_RAMP_ALPHA = 0.7;
/** The colours along the track of a gradient by value: they are equally far apart, so few are enough. */
const VALUE_STOPS = 32;
/** The forced-colours outline of the track (T22-030). */
const FORCED_OUTLINE = 'CanvasText';

/** What a frame keeps to scroll a horizontal gauge (ADR-0047; `LayerInput.gauge`). */
export interface GaugeInput {
  /** The scroll the frame asks for (CSS px); the draw clamps it to the layout. */
  readonly scroll: number;
  readonly api: BarScroll;
}

/** A rounded rectangle path (`r` clamped to fit). */
function roundRect(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rr === 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  const H = Math.PI / 2;
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arc(x + w - rr, y + rr, rr, 3 * H, 4 * H);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arc(x + w - rr, y + h - rr, rr, 0, H);
  ctx.lineTo(x + rr, y + h);
  ctx.arc(x + rr, y + h - rr, rr, H, 2 * H);
  ctx.lineTo(x, y + rr);
  ctx.arc(x + rr, y + rr, rr, 2 * H, 3 * H);
  ctx.closePath();
}

/** The colour of a row without a state colour of its own: its series colour (T22-004). */
function seriesColour(colours: ThemeColours, r: CategoryRow): string {
  return colours.series[seriesColourIndex(r)] ?? colours.series[0] ?? colours.text;
}

/**
 * The gradient's stops along the whole track (T22-030): each band between two steps holds its
 * state's colour, and the colour ramps over `RAMP` either side of each step.
 */
function rampStops(
  spec: BargaugeSpec,
  th: Thresholds,
  colours: ThemeColours,
): (readonly [number, string])[] {
  const { min, max } = spec.scale;
  const span = max - min;
  const cuts = [
    ...new Set(
      th.steps
        .map((s) => (s.value - min) / span)
        .filter((f) => Number.isFinite(f) && f > 0 && f < 1),
    ),
  ].sort((a, b) => a - b);
  const edges = [0, ...cuts, 1];
  const stops: (readonly [number, string])[] = [];
  for (let j = 0; j + 1 < edges.length; j++) {
    const f0 = edges[j] ?? 0;
    const f1 = edges[j + 1] ?? 1;
    const mid = (f0 + f1) / 2;
    const c = colours.state[stateOf(th, min + mid * span) ?? 'ok'];
    const a = j === 0 ? 0 : Math.min(f0 + RAMP, mid);
    const b = j + 2 === edges.length ? 1 : Math.max(f1 - RAMP, mid);
    stops.push([a, c], [b, c]);
  }
  return stops;
}

/** The value ramp's stops along the whole track (T30-002): a colour stands for the same value on every row. */
const valueStops = ({ valueRamp }: ThemeColours): (readonly [number, string])[] =>
  Array.from({ length: VALUE_STOPS + 1 }, (_, i) => {
    const at = i / VALUE_STOPS;
    return [at, lutColour(valueRamp, at)] as const;
  });

/** Keys and bands of a row set, kept while its layout holds (ADR-0047: no per-scroll garbage). */
interface Bands {
  readonly sig: string;
  readonly scales: BargaugeSpec['tileScale'];
  readonly keys: readonly string[];
  readonly bands: readonly BarHit[];
}
const bandCache = new WeakMap<readonly CategoryRow[], Bands>();

function bandsOf(spec: BargaugeSpec, rows: readonly CategoryRow[], lay: GaugeLayout): Bands {
  const sig = [
    lay.horizontal,
    lay.pitch,
    lay.track0,
    lay.track1,
    lay.viewport.x,
    lay.viewport.y,
    spec.scale.min,
    spec.scale.max,
  ].join('|');
  const hit = bandCache.get(rows);
  if (hit?.sig === sig && hit.scales === spec.tileScale) return hit;
  const frac = (v: number, { min, max }: ValueRange): number =>
    Number.isFinite(v) ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0;
  const len = lay.horizontal ? lay.track1 - lay.track0 : lay.track0 - lay.track1;
  const bands = rows.map((r, k): BarHit => {
    const lo = (lay.horizontal ? lay.viewport.y : lay.viewport.x) + k * lay.pitch;
    const centre = lo + lay.pitch / 2;
    const end = frac(r.value, spec.tileScale?.[r.key]?.scale ?? spec.scale) * len;
    return {
      key: r.key,
      index: k,
      lo,
      hi: lo + lay.pitch,
      xCss: lay.horizontal ? lay.track0 + end : centre,
      yCss: lay.horizontal ? centre : lay.track0 - end,
      row: {
        key: r.key,
        name: r.name,
        colourIndex: r.state === null && !rampedBar(r) ? seriesColourIndex(r) : null,
        value: r.value,
      },
    };
  });
  const out = { sig, scales: spec.tileScale, keys: rows.map((r) => r.key), bands };
  bandCache.set(rows, out);
  return out;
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

/** A row's track box: H the value axis along x; V the column, the value axis up. */
interface Track {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * The fill of one row in its mode, `fill` the share of the track it covers (the grow-in applied);
 * returns the filled box (null when nothing is filled).
 */
function drawFill(
  i: LayerInput,
  spec: BargaugeSpec,
  th: Thresholds | null,
  /** The colour of a row without a state's: its series', or muted when it is not judged. */
  own: string,
  /** The share of its scale that its value is at, where its colour goes by it (T28-004) in place of `own`; else null. */
  by: number | null,
  r: CategoryRow,
  g: Track,
  horizontal: boolean,
  fill: number,
): Track | null {
  const { ctx, colours } = i;
  const len = horizontal ? g.w : g.h;
  const along = fill * len;
  const box: Track = horizontal
    ? { x: g.x, y: g.y, w: along, h: g.h }
    : { x: g.x, y: g.y + g.h - along, w: g.w, h: along };
  const finite = Number.isFinite(r.value);
  const ramp = (at: number): string => lutColour(colours.valueRamp, at);
  const solid = r.state !== null ? colours.state[r.state] : by === null ? own : ramp(by);
  // What a value mapping says is about this value, not about its places on the scale (T28-005): one colour.
  const steps = r.mapped === true ? null : th;
  if (spec.mode === 'lcd') {
    const n = lcdCount(len);
    const value = spec.scale.min + fill * (spec.scale.max - spec.scale.min);
    for (let k = 0; k < n; k++) {
      const at = lcdValue(k, len, spec.scale);
      const lit = finite && at <= value;
      if (!lit && !spec.track) continue;
      ctx.fillStyle = !lit
        ? colours.chip
        : steps === null
          ? by === null
            ? solid
            : ramp((at - spec.scale.min) / (spec.scale.max - spec.scale.min))
          : colours.state[stateOf(steps, at) ?? 'ok'];
      const off = k * (LCD_SEGMENT + LCD_GAP);
      if (horizontal) ctx.fillRect(g.x + off, g.y, LCD_SEGMENT, g.h);
      else ctx.fillRect(g.x, g.y + g.h - off - LCD_SEGMENT, g.w, LCD_SEGMENT);
    }
    return finite && along > 0 ? box : null;
  }
  if (!(along > 0) || !finite) return null;
  if (spec.mode === 'basic' || i.plain === true) {
    ctx.fillStyle = solid;
  } else if (steps !== null || by !== null) {
    // The ramp spans the whole track: a colour stands for the same value on every row.
    const grad = horizontal
      ? ctx.createLinearGradient(g.x, 0, g.x + g.w, 0)
      : ctx.createLinearGradient(0, g.y + g.h, 0, g.y);
    const stops = steps === null ? valueStops(colours) : rampStops(spec, steps, colours);
    for (const [at, c] of stops) grad.addColorStop(at, c);
    ctx.fillStyle = grad;
  } else {
    const grad = horizontal
      ? ctx.createLinearGradient(box.x, 0, box.x + box.w, 0)
      : ctx.createLinearGradient(0, box.y + box.h, 0, box.y);
    grad.addColorStop(0, withAlpha(solid, PLAIN_RAMP_ALPHA));
    grad.addColorStop(1, withAlpha(solid, 1));
    ctx.fillStyle = grad;
  }
  roundRect(ctx, box.x, box.y, box.w, box.h, TRACK_RADIUS);
  ctx.fill();
  if (i.plain !== true) {
    // Lit across its thickness, as every bar: bright along one side, deep along the other.
    const lit = horizontal
      ? ctx.createLinearGradient(0, box.y, 0, box.y + box.h)
      : ctx.createLinearGradient(box.x, 0, box.x + box.w, 0);
    lit.addColorStop(0, withAlpha(lighten(solid, 0.6), 0.42));
    lit.addColorStop(0.45, withAlpha(solid, 0));
    lit.addColorStop(1, withAlpha(darken(solid, 0.75), 0.5));
    ctx.fillStyle = lit;
    ctx.fill();
  }
  return box;
}

/** The step ticks across one row's track: 2 px in the step's state colour (T22-029). */
function drawTicks(i: LayerInput, spec: BargaugeSpec, g: Track, horizontal: boolean): void {
  const { ctx } = i;
  const { min, max } = spec.scale;
  for (const l of spec.thresholds ?? []) {
    if (!Number.isFinite(l.value) || l.value <= min || l.value >= max) continue;
    const f = (l.value - min) / (max - min);
    ctx.fillStyle = i.plain === true ? FORCED_OUTLINE : i.colours.state[l.state];
    if (horizontal) ctx.fillRect(Math.round(g.x + f * g.w), g.y - 2, 2, g.h + 4);
    else ctx.fillRect(g.x - 2, Math.round(g.y + g.h - f * g.h), g.w + 4, 2);
  }
}

/** The thumb of the rows' scroll, in a gutter at the right edge of the viewport. */
function drawScrollbar(i: LayerInput, lay: GaugeLayout, off: number): void {
  if (!(lay.maxScroll > 0)) return;
  const { ctx } = i;
  const v = lay.viewport;
  const h = Math.max(16, (v.height * v.height) / lay.content);
  const y = v.y + (off / lay.maxScroll) * (v.height - h);
  const x = i.cssW - SCROLLBAR - space['0-5'];
  ctx.fillStyle = i.colours.chip;
  roundRect(ctx, x, v.y, SCROLLBAR, v.height, SCROLLBAR / 2);
  ctx.fill();
  ctx.fillStyle = i.plain === true ? FORCED_OUTLINE : i.colours.axisText;
  roundRect(ctx, x, y, SCROLLBAR, h, SCROLLBAR / 2);
  ctx.fill();
}

/** A row's value, and before it the state glyph when the row is not OK (T22-023). */
function drawValue(
  i: LayerInput,
  spec: BargaugeSpec,
  r: CategoryRow,
  x: number,
  y: number,
  align: 'right' | 'center',
  /** What a mapping's text may take. */
  room: number,
): void {
  const { ctx, colours } = i;
  const text = gaugeValueIn(r, spec, room);
  const s = glyphState(r);
  ctx.textBaseline = 'middle';
  ctx.font = GAUGE_VALUE_FONT;
  ctx.textAlign = align;
  ctx.fillStyle = s === null ? colours.text : colours.stateText[s];
  ctx.fillText(text, x, y);
  if (s === null) return;
  const w = monoWidth(text);
  const left = align === 'right' ? x - w : x - w / 2;
  ctx.font = BAR_FONT;
  ctx.textAlign = 'right';
  ctx.fillText(StateColours[s].glyph, left - space['1'], y);
}

export function drawBargauge(
  i: LayerInput,
  spec: BargaugeSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  const { ctx, colours } = i;
  ctx.font = BAR_FONT;
  const lay = gaugeLayout(spec, rows, i.cssW, i.cssH, (s) => ctx.measureText(s).width);
  const horizontal = lay.horizontal;
  const off = horizontal ? Math.min(lay.maxScroll, Math.max(0, i.gauge?.scroll ?? 0)) : 0;
  const len = horizontal ? lay.track1 - lay.track0 : lay.track0 - lay.track1;
  const plot: PlotRect = horizontal
    ? { x: lay.track0, y: lay.viewport.y, width: len, height: lay.viewport.height }
    : { x: lay.viewport.x, y: lay.track1, width: lay.content, height: len };
  const area: PlotRect = horizontal
    ? lay.viewport
    : { x: lay.viewport.x, y: 0, width: lay.content, height: i.cssH };
  const base = frameSummary(
    'bargauge',
    i.window,
    plot,
    coverage.total,
    coverage.drawn,
    { ...drawnStats(rows), last: null },
    { min: spec.scale.min, max: spec.scale.max, manual: false },
  );
  const { keys, bands } = bandsOf(spec, rows, lay);
  const pick: BarPick = {
    kind: 'barchart',
    ref: NO_REF,
    horizontal,
    area,
    plot,
    bands,
    scroll: i.gauge?.api ?? null,
    gauge: horizontal
      ? {
          pitch: lay.pitch,
          top: lay.viewport.y,
          height: lay.viewport.height,
          maxScroll: lay.maxScroll,
          scroll: off,
        }
      : null,
  };
  const summary: FrameSummary = {
    ...base,
    coverage,
    ...(lay.names === null ? { namesHidden: true as const } : {}),
  };
  const model: LayerModel = { summary, pick, labelW: 0, valueDomain: null, bandHeld: false };
  if (!(len > 0) || rows.length === 0) return model;
  const grow = i.barMotion?.grow ?? 1;
  const plain = i.plain === true;
  const matched = matchedKeys(i.selection, keys);
  // The rows in view (H), or every column (V).
  const first = horizontal ? Math.max(0, Math.floor(off / lay.pitch)) : 0;
  const last = horizontal
    ? Math.min(rows.length - 1, Math.floor((off + lay.viewport.height) / lay.pitch))
    : rows.length - 1;
  const right = i.cssW - space['2'] - (lay.maxScroll > 0 ? SCROLLBAR + space['1'] : 0);
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.x, area.y, area.width, area.height);
  ctx.clip();
  for (let k = first; k <= last; k++) {
    const r = rows[k];
    if (r === undefined) continue;
    const at = tileSpec(spec, r.key);
    const th = specThresholds(at);
    const { min, max } = at.scale;
    const why = rowWhy(spec, r);
    const own = why === null || r.mapped === true ? seriesColour(colours, r) : colours.axisText;
    const lo = (horizontal ? lay.viewport.y : lay.viewport.x) + k * lay.pitch - off;
    const centre = lo + lay.pitch / 2;
    const across = Math.round(centre - lay.thick / 2);
    const g: Track = horizontal
      ? { x: lay.track0, y: across, w: len, h: lay.thick }
      : { x: across, y: lay.track1, w: lay.thick, h: len };
    const hit = matched?.has(r.key) === true;
    const alpha = matched !== null ? (hit ? 1 : colours.dimmed) : (i.barMotion?.alpha(r.key) ?? 1);
    ctx.globalAlpha = alpha;
    // The headroom up to max (the LCD's unlit segments are its track).
    if (spec.track && spec.mode !== 'lcd') {
      ctx.fillStyle = colours.chip;
      roundRect(ctx, g.x, g.y, g.w, g.h, TRACK_RADIUS);
      ctx.fill();
      if (!plain) {
        ctx.fillStyle = grooveFill(ctx, colours, g.x, g.y, g.w, g.h, horizontal);
        ctx.fill();
      }
    }
    const v = Number.isFinite(r.value) ? Math.min(max, Math.max(min, r.value)) : min;
    const share = (v - min) / (max - min);
    const by = !plain && why === null && rampedBar(r) ? share : null;
    const box = drawFill(i, at, th, own, by, r, g, horizontal, share * grow);
    if (plain) {
      ctx.strokeStyle = FORCED_OUTLINE;
      ctx.lineWidth = 1;
      ctx.strokeRect(g.x + 0.5, g.y + 0.5, g.w - 1, g.h - 1);
    }
    drawTicks(i, at, g, horizontal);
    if (hit && box !== null) drawFocusRing(ctx, colours, box.x, box.y, box.w, box.h);
    // T25-006: a selection dims the names and values too; the hover dims only the fill.
    ctx.globalAlpha = matched !== null ? alpha : 1;
    const name = lay.names?.[k] ?? null;
    ctx.font = BAR_FONT;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = colours.axisText;
    if (horizontal) {
      if (name !== null) {
        ctx.textAlign = 'left';
        ctx.fillText(name, space['2'], centre);
        // Why the row has no state, after its name where the column has the room (#565).
        const x = space['2'] + ctx.measureText(name).width + WHY_GAP;
        if (why !== null && x + ctx.measureText(why).width <= lay.nameW - space['2']) {
          ctx.fillText(why, x, centre);
        }
      }
      drawValue(i, spec, r, right, centre, 'right', mappedRoom(spec, i.cssW, lay.pitch, 0));
    } else {
      if (name !== null) {
        // Bottom to top, its end under the column (as the bar chart's vertical names).
        ctx.save();
        ctx.translate(centre, lay.track0 + space['1']);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'right';
        const w = why === null ? 0 : ctx.measureText(why).width + WHY_GAP;
        const both = w > 0 && ctx.measureText(name).width + w <= lay.nameW - space['1'];
        ctx.fillText(name, both ? -w : 0, 0);
        if (why !== null && both) ctx.fillText(why, 0, 0);
        ctx.restore();
      }
      const room = mappedRoom(spec, i.cssW, lay.pitch, glyphState(r) === null ? 0 : lay.glyph);
      drawValue(i, spec, r, centre, lay.track1 - lay.valueW / 2, 'center', room);
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
  drawScrollbar(i, lay, off);
  return model;
}
