/**
 * The pie and donut on Canvas 2D (T22 §4.2, T22-004, T22-009; #175, ADR-0028 as amended): the
 * interim engine's wedges until #69 gives the GPU engine M5 wedges and M8 text. One filled path per
 * wedge in draw order from 12 o'clock, in its state colour with thresholds, else its series colour
 * (`series-{1 + seriesColourIndex}`), the `other (n)` aggregate in `category-other`, as a
 * cut, polished facet with sharp bevels (T22-001; plain under forced colours); under the patterns preference its pattern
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

/** The bevels' width: a share of the radius, 3 to 7 CSS px. */
const bevelOf = (r: number): number => Math.min(7, Math.max(3, r * 0.045));

/** A band of wedge `w` between the radii `from` and `to`, as the current path. */
function bandPath(ctx: Ctx2D, l: PieLayout, w: Wedge, from: number, to: number): void {
  ctx.beginPath();
  ctx.arc(l.cx, l.cy, to, w.a0, w.a1);
  ctx.arc(l.cx, l.cy, from, w.a1, w.a0, true);
  ctx.closePath();
}

/**
 * A wedge as a cut, polished facet in its own colour (owner decision 2026-12-25): the light sweeps round
 * it, bright at its first edge and deep at its last, so each facet stands off the next; a hard bevel
 * catches the light along the outer edge, and on a ring a dark one falls away along the inner. Every
 * edge is sharp: no round tube, no gloss spot, no soft shadow. The hue never changes, so the wedge still
 * matches its legend.
 */
function facet(ctx: Ctx2D, l: PieLayout, w: Wedge, colour: string): void {
  const turn = (w.a1 - w.a0) / (2 * Math.PI);
  const g = ctx.createConicGradient(w.a0, l.cx, l.cy);
  g.addColorStop(0, lighten(colour, 0.28));
  g.addColorStop(turn * 0.45, colour);
  g.addColorStop(turn, darken(colour, 0.36));
  ctx.fillStyle = g;
  ctx.fill();
  const b = bevelOf(l.r);
  bandPath(ctx, l, w, l.r - b, l.r);
  ctx.fillStyle = withAlpha(lighten(colour, 1), 0.26);
  ctx.fill();
  if (l.inner > 0) {
    bandPath(ctx, l, w, l.inner, l.inner + b);
    ctx.fillStyle = withAlpha(darken(colour, 1), 0.3);
    ctx.fill();
  }
  // The bevel's cut: a hairline of light where the face meets it.
  ctx.beginPath();
  ctx.arc(l.cx, l.cy, l.r - b, w.a0, w.a1);
  ctx.strokeStyle = withAlpha(lighten(colour, 1), 0.5);
  ctx.lineWidth = 1;
  ctx.stroke();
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
      // A dimmed wedge lies on the panel's ground.
      ctx.globalAlpha = 1;
      ctx.fillStyle = colours.background;
      ctx.fill();
      ctx.globalAlpha = colours.dimmed;
    }
    const pattern = i.pattern?.(w.pattern) ?? null;
    if (solid) {
      facet(ctx, l, w, fill);
      if (pattern !== null) wedgePath(ctx, l, w);
    } else {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (pattern !== null) {
      ctx.fillStyle = pattern;
      ctx.fill();
    }
    ctx.restore();
  });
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
