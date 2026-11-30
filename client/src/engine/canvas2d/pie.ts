/**
 * The pie and donut on Canvas 2D (T22 §4.2, T22-004, T22-009; #175, ADR-0028 as amended): the
 * interim engine's wedges until #69 gives the GPU engine M5 wedges and M8 text. One filled path per
 * wedge in draw order from 12 o'clock, in its state colour with thresholds, else its series colour
 * (`series-{1 + seriesColourIndex}`), the `other (n)` aggregate in `category-other`; its pattern
 * (`CATEGORY_PATTERNS[i]`, the aggregate's `grid`) over it in `pattern-ink`, so no wedge is told
 * apart by colour alone (VIZ-067); a 1 px `surface-1` seam between wedges. A wedge with room
 * carries its label (`percent`, `value` or `name`) on a chip; an aggregate too thin for one gets a
 * leader-line label. A donut shows the total in its hole. A selection dims the wedges it does not
 * hold (an aggregate matches when any member does, T22-008). Nothing is tilted or shaded (T22-001).
 */
import type { CategoryRow, Coverage } from '../../data/frames';
import { formatValue, type Unit } from '../../i18n/format';
import { font, space } from '../../styles/tokens';
import type { PieSpec } from '../api';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { BAR_FONT, BAR_LABEL_HEIGHT, layoutPlot } from './layout';
import { seriesColourIndex, withAlpha } from './palette';
import {
  pieLayout,
  pieShare,
  pieWhole,
  polar,
  type PieLayout,
  type PieWhole,
  type Wedge,
} from './pieLayout';
import { matchedKeys } from './selection';
import { frameSummary } from './summary';

const NO_UNIT: Unit = { kind: 'none' };
/** An aggregate thinner than this many CSS px gets a leader-line label (T22-004). */
const LEADER_ARC_PX = 6;
const LEADER_PX = space['3'];
const TOTAL_FONT = `${String(font.weight.semibold)} ${String(font.size.lg)}px ${font.family.ui}`;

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

/** The label text of `row` under `spec.labels`; null for `none`. */
export function wedgeLabel(spec: PieSpec, row: CategoryRow, whole: PieWhole): string | null {
  switch (spec.labels) {
    case 'none':
      return null;
    case 'name':
      return row.name;
    case 'value':
      return formatValue(row.value, spec.unit);
    case 'percent':
      return whole.sum > 0 ? `${formatValue(pieShare(row.value, whole) * 100, NO_UNIT)} %` : null;
  }
}

/** A label on a `chip` behind `text`, centred at (x, y). */
function chipLabel(i: LayerInput, text: string, x: number, y: number): void {
  const { ctx } = i;
  const w = ctx.measureText(text).width + 2 * space['1'];
  const h = BAR_LABEL_HEIGHT;
  ctx.fillStyle = withAlpha(i.colours.chip, 0.85);
  ctx.fillRect(Math.round(x - w / 2), Math.round(y - h / 2), Math.round(w), h);
  ctx.fillStyle = i.colours.text;
  ctx.fillText(text, x, y);
}

export function drawPie(
  i: LayerInput,
  spec: PieSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  const { ctx, colours } = i;
  const l = pieLayout(rows, i.cssW, i.cssH, spec.donut);
  const whole = pieWhole(rows.map((x) => x.value));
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
  rows.forEach((x, k) => {
    const w = l.wedges[k];
    if (w === undefined || w.a1 <= w.a0) return;
    const hit = matched === null || keysOf(x).some((key) => matched.has(key));
    ctx.save();
    ctx.globalAlpha = hit ? 1 : colours.dimmed;
    wedgePath(ctx, l, w);
    ctx.fillStyle =
      x.members !== null
        ? colours.categoryOther
        : x.state !== null
          ? colours.state[x.state]
          : (colours.series[seriesColourIndex(x)] ?? colours.categoryOther);
    ctx.fill();
    const pattern = i.pattern?.(w.pattern) ?? null;
    if (pattern !== null) {
      ctx.fillStyle = pattern;
      ctx.fill();
    }
    ctx.strokeStyle = colours.background;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  });
  // Labels: on the wedge when the arc at the label radius holds the chip, else (an aggregate) a
  // leader line out of the pie.
  ctx.font = BAR_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const at = l.inner > 0 ? (l.r + l.inner) / 2 : l.r * 0.62;
  rows.forEach((x, k) => {
    const w = l.wedges[k];
    if (w === undefined) return;
    const mid = (w.a0 + w.a1) / 2;
    const text = wedgeLabel(spec, x, whole);
    const arc = (w.a1 - w.a0) * at;
    if (text !== null && arc >= ctx.measureText(text).width + 2 * space['2']) {
      const p = polar(l, mid, at);
      chipLabel(i, text, p.x, p.y);
      return;
    }
    if (x.members !== null && (w.a1 - w.a0) * l.r < LEADER_ARC_PX) {
      const a = polar(l, mid, l.r);
      const b = polar(l, mid, l.r + LEADER_PX);
      ctx.strokeStyle = colours.axisText;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.fillStyle = colours.text;
      ctx.textAlign = Math.cos(mid) >= 0 ? 'left' : 'right';
      ctx.fillText(x.name, b.x + (Math.cos(mid) >= 0 ? 2 : -2), b.y);
      ctx.textAlign = 'center';
    }
  });
  // The donut's hole holds the total.
  if (l.inner >= 2 * BAR_LABEL_HEIGHT) {
    ctx.font = TOTAL_FONT;
    ctx.fillStyle = colours.text;
    // The parts' sum, rebuilt from the overflow-safe whole: the true total, ∞ only if it is.
    ctx.fillText(formatValue(whole.max * whole.sum, spec.unit), l.cx, l.cy);
  }
  return model;
}
