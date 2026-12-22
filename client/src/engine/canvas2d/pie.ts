/**
 * The pie and donut on Canvas 2D (T22 §4.2, T22-004, T22-009; #175, ADR-0028 as amended): the
 * interim engine's wedges until #69 gives the GPU engine M5 wedges and M8 text. One filled path per
 * wedge in draw order from 12 o'clock, in its state colour with thresholds, else its series colour
 * (`series-{1 + seriesColourIndex}`), the `other (n)` aggregate in `category-other`, as a
 * lit, rounded surface with a gloss and a soft shadow (T22-001; plain under forced colours); under the patterns preference its pattern
 * (`CATEGORY_PATTERNS[i]`, the aggregate's `grid`) over it in `pattern-ink` (VIZ-067); a seam of
 * the panel's ground between wedges. A wedge with room carries its label (`percent`, `value` or
 * `name`; a donut's always the percent) on its fill in `text-on-tint` (on a chip under patterns or
 * forced colours); a wedge too thin for its label has none (the legend names it). A donut shows the total and its caption in its hole.
 * A selection dims the wedges it does not hold (an aggregate matches when any member does,
 * T22-008). Nothing is tilted (T22-001).
 */
import type { CategoryRow, Coverage } from '../../data/frames';
import { formatValue, type Unit } from '../../i18n/format';
import { t } from '../../i18n/t';
import { font, space } from '../../styles/tokens';
import type { PieSpec } from '../api';
import { darken, lighten } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { BAR_LABEL_HEIGHT, layoutPlot } from './layout';
import { seriesColourIndex, withAlpha } from './palette';
import {
  pieLayout,
  pieRowShare,
  pieRowWhole,
  pieTotalText,
  pieValueText,
  polar,
  type PieLayout,
  type PieWhole,
  type Wedge,
} from './pieLayout';
import { matchedKeys } from './selection';
import { frameSummary } from './summary';

const NO_UNIT: Unit = { kind: 'none' };
/** The wedge labels: the UI face at the bar size, medium. */
const LABEL_FONT = `${String(font.weight.medium)} ${String(font.size.sm)}px ${font.family.ui}`;
/** The total's figures, sized to the hole; its caption under them. */
const totalFont = (px: number): string =>
  `${String(font.weight.semibold)} ${String(px)}px ${font.family.ui}`;
const CAPTION_FONT = `${String(font.weight.medium)} ${String(font.size.xs)}px ${font.family.ui}`;
/** The total's largest figures (CSS px): the display size. */
const TOTAL_MAX_PX = font.size.display;
/** The seam between wedges (CSS px): 1.5 on a pie of radius 48 or more, else 1. */
const seamOf = (r: number): number => (r >= 48 ? 1.5 : 1);

function wedgePath(ctx: Ctx2D, l: PieLayout, w: Wedge): void {
  ctx.beginPath();
  if (l.inner > 0) {
    const s = polar(l, w.a0, l.inner);
    ctx.moveTo(s.x, s.y);
  } else ctx.moveTo(l.cx, l.cy);
  ctx.arc(l.cx, l.cy, l.r, w.a0, w.a1);
  if (l.inner > 0) ctx.arc(l.cx, l.cy, l.inner, w.a1, w.a0, true);
  ctx.closePath();
}

/**
 * The label text of `row` under `spec.labels`; null for `none`. A donut's labels are always the
 * percent: its hole holds the total and its legend the names and values, so a share is the one
 * thing a label adds.
 */
export function wedgeLabel(spec: PieSpec, row: CategoryRow, whole: PieWhole): string | null {
  const mode = spec.donut && spec.labels !== 'none' ? 'percent' : spec.labels;
  switch (mode) {
    case 'none':
      return null;
    case 'name':
      return row.name;
    case 'value':
      return pieValueText(row, spec.unit);
    case 'percent':
      return whole.sum > 0 ? `${formatValue(pieRowShare(row, whole) * 100, NO_UNIT)} %` : null;
  }
}

/**
 * A wedge's label centred at (x, y): straight on the fill in `text-on-tint`; over a pattern (the
 * "Patterns on charts" preference) or under forced colours on a `chip`, so it stays legible.
 */
function wedgeText(i: LayerInput, text: string, x: number, y: number, chip: boolean): void {
  const { ctx } = i;
  if (chip) {
    const w = ctx.measureText(text).width + 2 * space['1'];
    const h = BAR_LABEL_HEIGHT;
    ctx.fillStyle = withAlpha(i.colours.chip, 0.85);
    ctx.fillRect(Math.round(x - w / 2), Math.round(y - h / 2), Math.round(w), h);
    ctx.fillStyle = i.colours.text;
  } else ctx.fillStyle = i.colours.textOnTint;
  ctx.fillText(text, x, y);
}

/** The light's direction, unit: from the upper left, as every card's light (VL-023). */
const LIGHT = { x: -0.6, y: -0.8 } as const;

/** The whole ring (or disc) as one path, the hole wound the other way. */
function ringPath(ctx: Ctx2D, l: PieLayout, r = l.r): void {
  ctx.beginPath();
  ctx.arc(l.cx, l.cy, r, 0, 2 * Math.PI);
  if (l.inner > 0) ctx.arc(l.cx, l.cy, l.inner, 2 * Math.PI, 0, true);
  ctx.closePath();
}

/** The soft shadow the ring casts on its panel: down and out, within the pie's `space-2` margin. */
function castShadow(ctx: Ctx2D, l: PieLayout, ground: string): void {
  const black = darken(ground, 1);
  const drop = Math.min(space['1'], l.r * 0.05);
  const out = l.r + space['2'] - drop;
  const y = l.cy + drop;
  const g = ctx.createRadialGradient(l.cx, y, l.r * 0.86, l.cx, y, out);
  g.addColorStop(0, withAlpha(black, 0.5));
  g.addColorStop(0.5, withAlpha(black, 0.26));
  g.addColorStop(1, withAlpha(black, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(l.cx, y, out, 0, 2 * Math.PI);
  if (l.inner > 0) ctx.arc(l.cx, l.cy, l.inner, 2 * Math.PI, 0, true);
  ctx.closePath();
  ctx.fill();
}

/**
 * A wedge's body in its own colour, lit across the whole pie from the upper left: brighter towards
 * the light, deeper away from it. The hue never changes, so the wedge still matches its legend.
 */
function litFill(ctx: Ctx2D, l: PieLayout, colour: string): CanvasGradient {
  const g = ctx.createLinearGradient(
    l.cx + LIGHT.x * l.r,
    l.cy + LIGHT.y * l.r,
    l.cx - LIGHT.x * l.r,
    l.cy - LIGHT.y * l.r,
  );
  g.addColorStop(0, lighten(colour, 0.1));
  g.addColorStop(0.45, colour);
  g.addColorStop(1, darken(colour, 0.26));
  return g;
}

/**
 * The wedge's round surface (T22-001, owner decision 2026-12-21): a donut's ring is a tube, its
 * crown lit and both edges turning away; a pie is a lens with a bevelled rim.
 */
function dome(ctx: Ctx2D, l: PieLayout, colour: string): void {
  const g = ctx.createRadialGradient(l.cx, l.cy, l.inner, l.cx, l.cy, l.r);
  const deep = darken(colour, 0.7);
  const crown = lighten(colour, 0.6);
  if (l.inner > 0) {
    g.addColorStop(0, withAlpha(deep, 0.62));
    g.addColorStop(0.22, withAlpha(deep, 0.14));
    g.addColorStop(0.36, withAlpha(crown, 0.1));
    g.addColorStop(0.56, withAlpha(crown, 0.2));
    g.addColorStop(0.74, withAlpha(crown, 0.06));
    g.addColorStop(0.86, withAlpha(deep, 0.12));
    g.addColorStop(1, withAlpha(deep, 0.6));
  } else {
    g.addColorStop(0, withAlpha(crown, 0.22));
    g.addColorStop(0.6, withAlpha(crown, 0.04));
    g.addColorStop(0.86, withAlpha(deep, 0.08));
    g.addColorStop(0.925, withAlpha(crown, 0.34));
    g.addColorStop(0.95, withAlpha(deep, 0.1));
    g.addColorStop(1, withAlpha(deep, 0.6));
  }
  ctx.fillStyle = g;
  ctx.fill();
}

/** The gloss over the finished ring: one soft highlight where the light meets the surface. */
function gloss(ctx: Ctx2D, l: PieLayout, ground: string): void {
  const white = lighten(ground, 1);
  const at = l.inner > 0 ? (l.r + l.inner) / 2 : l.r * 0.55;
  const x = l.cx + LIGHT.x * at;
  const y = l.cy + LIGHT.y * at;
  const g = ctx.createRadialGradient(x, y, 0, x, y, l.r * 0.75);
  g.addColorStop(0, withAlpha(white, 0.24));
  g.addColorStop(0.3, withAlpha(white, 0.06));
  g.addColorStop(1, withAlpha(white, 0));
  ctx.fillStyle = g;
  ringPath(ctx, l);
  ctx.fill();
}

export function drawPie(
  i: LayerInput,
  spec: PieSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  const { ctx, colours } = i;
  const l = pieLayout(rows, i.cssW, i.cssH, spec.donut);
  const whole = pieRowWhole(rows);
  const plot = layoutPlot('pie', i.cssW, i.cssH, 0);
  const finite = rows.filter((x) => x.members === null).map((x) => x.value);
  const summary = {
    ...frameSummary(
      'pie',
      i.window,
      plot,
      coverage.total,
      coverage.drawn,
      {
        min: finite.length === 0 ? null : Math.min(...finite),
        max: finite.length === 0 ? null : Math.max(...finite),
        last: null,
      },
      null,
    ),
    coverage,
  };
  const model: LayerModel = { summary, pick: null, labelW: 0, valueDomain: null, bandHeld: false };
  if (l.r <= 0 || whole.sum <= 0) return model;
  const keysOf = (x: CategoryRow): string[] =>
    x.members === null ? [x.key] : x.members.map((m) => m.key);
  const matched = matchedKeys(i.selection, rows.flatMap(keysOf));
  const solid = i.plain !== true;
  if (solid) castShadow(ctx, l, colours.background);
  rows.forEach((x, k) => {
    const w = l.wedges[k];
    if (w === undefined || w.a1 <= w.a0) return;
    const hit = matched === null || keysOf(x).some((key) => matched.has(key));
    ctx.save();
    ctx.globalAlpha = hit ? 1 : colours.dimmed;
    wedgePath(ctx, l, w);
    const fill =
      x.members !== null
        ? colours.categoryOther
        : x.state !== null
          ? colours.state[x.state]
          : (colours.series[seriesColourIndex(x)] ?? colours.categoryOther);
    if (!hit) {
      // A dimmed wedge lies on the panel's ground, not on the shadow.
      ctx.globalAlpha = 1;
      ctx.fillStyle = colours.background;
      ctx.fill();
      ctx.globalAlpha = colours.dimmed;
    }
    ctx.fillStyle = solid ? litFill(ctx, l, fill) : fill;
    ctx.fill();
    if (solid) dome(ctx, l, fill);
    const pattern = i.pattern?.(w.pattern) ?? null;
    if (pattern !== null) {
      ctx.fillStyle = pattern;
      ctx.fill();
    }
    ctx.restore();
  });
  if (solid) gloss(ctx, l, colours.background);
  // The seams: a clear gap of the panel's ground between wedges, drawn over them all.
  if (rows.length > 1) {
    ctx.save();
    ctx.strokeStyle = colours.background;
    ctx.lineWidth = seamOf(l.r);
    ctx.lineCap = 'butt';
    for (const w of l.wedges) {
      if (!(w.a1 > w.a0)) continue;
      const a = polar(l, w.a0, l.inner);
      const b = polar(l, w.a0, l.r + 1);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.restore();
  }
  // Labels: on the wedge when the arc at the label radius holds the chip, else (an aggregate) a
  // leader line out of the pie.
  ctx.font = LABEL_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const at = l.inner > 0 ? (l.r + l.inner) / 2 : l.r * 0.64;
  const chip = i.plain === true || i.patterns === true;
  // The ring's thickness must hold a line of text for a label inside it.
  const thick = l.inner > 0 ? l.r - l.inner : l.r;
  rows.forEach((x, k) => {
    const w = l.wedges[k];
    if (w === undefined) return;
    const mid = (w.a0 + w.a1) / 2;
    const text = wedgeLabel(spec, x, whole);
    const arc = (w.a1 - w.a0) * at;
    if (
      text !== null &&
      thick >= BAR_LABEL_HEIGHT + space['1'] &&
      arc >= ctx.measureText(text).width + 2 * space['2']
    ) {
      const p = polar(l, mid, at);
      wedgeText(i, text, p.x, p.y, chip);
    }
  });
  // The donut's hole holds the total (overflow-safe: `≥ ‹the largest part›` when the true sum
  // overflows) in figures sized to the hole, its caption `total` under them when there is room.
  if (l.inner >= 2 * BAR_LABEL_HEIGHT) {
    const text = pieTotalText(rows, spec.unit);
    const room = 2 * l.inner * 0.78;
    let px = Math.max(font.size.md, Math.min(TOTAL_MAX_PX, Math.floor(l.inner * 0.42)));
    ctx.font = totalFont(px);
    const wide = ctx.measureText(text).width;
    if (wide > room && wide > 0) px = Math.max(font.size.sm, Math.floor((px * room) / wide));
    const caption = l.inner >= 2 * BAR_LABEL_HEIGHT + px * 0.6;
    const y = caption ? l.cy - BAR_LABEL_HEIGHT * 0.4 : l.cy;
    ctx.font = totalFont(px);
    ctx.fillStyle = colours.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, l.cx, y);
    if (caption) {
      ctx.font = CAPTION_FONT;
      ctx.fillStyle = colours.axisText;
      ctx.fillText(t('pie.total'), l.cx, y + px * 0.5 + BAR_LABEL_HEIGHT * 0.6);
    }
  }
  return model;
}
