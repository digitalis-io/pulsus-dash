/**
 * The pie and donut on Canvas 2D (T22 §4.2, T22-004, T22-009; #175, ADR-0028 as amended): the
 * interim engine's wedges until #69 gives the GPU engine M5 wedges and M8 text. One part per row
 * in draw order from 12 o'clock, in its state colour with thresholds, else its series colour
 * (`series-{1 + seriesColourIndex}`, the one its pie gave it), the `other (n)` aggregate in `category-other`, in one of the
 * four styles (`pieStyles.ts`; the default `dial`); forced colours draw every style as flat,
 * level fills with seams. Under the patterns preference each part has its pattern
 * (`CATEGORY_PATTERNS[i]`, the aggregate's `grid`) over it in `pattern-ink` (VIZ-067). A part with
 * room carries its label (`percent`, `value` or `name`; a donut's always the percent) with at least
 * 4.5 : 1 (on a chip under patterns or forced colours); one too thin has none (the legend names it).
 * A level donut shows the total and its caption in its hole. A selection takes the parts it does not
 * hold toward the panel's ground (an aggregate matches when any member does, T22-008).
 */
import type { CategoryRow, Coverage } from '../../data/frames';
import { formatValue, type Unit } from '../../i18n/format';
import { formatOf } from '../../vis/fieldFormat';
import { t } from '../../i18n/t';
import { font, space } from '../../styles/tokens';
import type { PieSpec, PieStyle } from '../api';
import { isLight } from './barFill';
import type { Ctx2D } from './ctx';
import type { LayerInput, LayerModel } from './draw';
import { BAR_LABEL_HEIGHT, layoutPlot } from './layout';
import { seriesColourIndex, withAlpha } from './palette';
import { blend, litFace, type Face } from './pieFace';
import {
  pieLayout,
  pieRowShare,
  pieRowWhole,
  OTHER_PIE_KEY,
  pieTotalText,
  pieValueText,
  polar,
  type PieLayout,
  type PieWhole,
  type Wedge,
} from './pieLayout';
import { dialLight, dialRadii, drawStyle, lightAxis, LIGHT, type Part } from './pieStyles';
import { matchedKeys } from './selection';
import { frameSummary } from './summary';

const NO_UNIT: Unit = { kind: 'none' };
/** The wedge labels: the UI face at the bar size, semibold. */
const LABEL_FONT = `${String(font.weight.semibold)} ${String(font.size.sm)}px ${font.family.ui}`;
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
 * A share on its part, `30 %`: whole, as the legend beside it has the decimals; one decimal above
 * 90 %, where a whole number would hide that there is another part.
 */
const shareText = (percent: number): string => {
  const near = percent > 90 && percent < 100 ? Math.min(99.9, Math.round(percent * 10) / 10) : null;
  return `${formatValue(near ?? Math.round(percent), NO_UNIT)} %`;
};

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
      return pieValueText(row, formatOf(spec.fieldFormat, row.key, spec.unit));
    case 'percent':
      return whole.sum > 0 ? shareText(pieRowShare(row, whole) * 100) : null;
  }
}

interface Label {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  /** Half its width, CSS px. */
  readonly half: number;
}

/** Where a style writes its labels, as a share of the radius: a donut's, a full pie's. */
const LABEL_AT: Readonly<Record<PieStyle, readonly [number, number]>> = {
  clean: [0.81, 0.7],
  dial: [0.76, 0.72],
  raised: [0.79, 0.7],
  '3d': [0.77, 0.7],
};

/** The corners of a label, about the pie's centre on its level top. */
function corners(l: PieLayout, b: Label): (readonly [number, number])[] {
  return [-1, 1].flatMap((sx) =>
    [-1, 1].map(
      (sy) =>
        [b.x + sx * b.half - l.cx, (b.y + (sy * font.size.sm) / 2 - l.cy) / l.squash] as const,
    ),
  );
}

/** Whether `label` lies inside its part `w`: between the radii `from` and `to`, 2 px off its sides. */
function fits(l: PieLayout, w: Wedge, label: Label, from: number, to: number): boolean {
  const mid = (w.a0 + w.a1) / 2;
  const half = (w.a1 - w.a0) / 2;
  return corners(l, label).every(([x, y]) => {
    const rad = Math.hypot(x, y);
    if (rad < from || rad > to) return false;
    // How far the corner is from the part's middle, round the circle the shorter way.
    const off = Math.atan2(y, x) - mid;
    return half >= Math.PI || Math.abs(Math.atan2(Math.sin(off), Math.cos(off))) + 2 / rad <= half;
  });
}

/**
 * The label of `w` where its style writes it, or as near to that as its box lies inside its part
 * (in a dial: between the total and the ring); null when it lies in it nowhere.
 */
function labelOf(ctx: Ctx2D, l: PieLayout, w: Wedge, text: string | null): Label | null {
  if (text === null) return null;
  const half = ctx.measureText(text).width / 2;
  const at = l.r * LABEL_AT[l.style][l.inner > 0 ? 0 : 1];
  const to = (l.style === 'dial' ? dialRadii(l).ring : l.r) - 1;
  const from = l.inner > 0 ? Math.max(l.inner + 1, l.style === 'dial' ? l.r * 0.48 : 0) : 0;
  const mid = (w.a0 + w.a1) / 2;
  // Across the ring first, then along the part: a large part has a place wherever the ring lies flat.
  for (let turn = 0; turn < (w.a1 - w.a0) / 2; turn += 0.08) {
    for (let d = 0; d < l.r / 3; d += 2) {
      for (const a of turn === 0 ? [mid] : [mid + turn, mid - turn]) {
        for (const rad of d === 0 ? [at] : [at - d, at + d]) {
          const label = { text, ...polar(l, a, rad), half };
          if (fits(l, w, label, from, to)) return label;
        }
      }
    }
  }
  return null;
}

/** The part of its style's light a label covers, 0 to 1. */
function lightSpan(l: PieLayout, b: Label): readonly [number, number] {
  const [x0, y0, x1, y1] = lightAxis(l);
  const [dx, dy] = [x1 - x0, y1 - y0];
  const ts = corners(l, b).map(([x, y]) => ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy));
  return [Math.min(...ts), Math.max(...ts)];
}

/** A dial's face: its label is in the text colour, on the light at its brightest under it. */
function dialFace(i: LayerInput, l: PieLayout, colour: string, b: Label | null): Face {
  const { colours } = i;
  const { from, to } = dialRadii(l);
  const far = b === null ? to : Math.max(...corners(l, b).map(([x, y]) => Math.hypot(x, y)));
  const t = Math.min(1, Math.max(0, (far - from) / Math.max(1, to - from)));
  const stops = dialLight(l, isLight(colours.background));
  const k = stops.findIndex(([s]) => s >= t);
  const [hi, lo] = [stops[k] ?? [1, 0], stops[Math.max(0, k - 1)] ?? [0, 0]];
  const alpha = hi[0] === lo[0] ? hi[1] : lo[1] + ((t - lo[0]) / (hi[0] - lo[0])) * (hi[1] - lo[1]);
  return { ink: colours.text, stops: [[0, blend(colour, colours.background, alpha)]] };
}

/**
 * A label: straight on its part in the face's ink; over a pattern (the "Patterns on charts"
 * preference) or under forced colours on a `chip`, so it stays legible.
 */
function drawLabel(i: LayerInput, b: Label, ink: string, chip: boolean): void {
  const { ctx } = i;
  if (chip) {
    const w = 2 * b.half + 2 * space['1'];
    const h = BAR_LABEL_HEIGHT;
    ctx.fillStyle = withAlpha(i.colours.chip, 0.85);
    ctx.fillRect(Math.round(b.x - w / 2), Math.round(b.y - h / 2), Math.round(w), h);
    ctx.fillStyle = i.colours.text;
  } else ctx.fillStyle = ink;
  ctx.fillText(b.text, b.x, b.y);
}

/** Forced colours: every part one flat fill, parted by seams of the panel's ground. */
function drawPlain(i: LayerInput, l: PieLayout, parts: readonly Part[]): void {
  const { ctx } = i;
  for (const x of parts) {
    wedgePath(ctx, l, x.w);
    ctx.fillStyle = x.colour;
    ctx.fill();
    if (x.pattern !== null) {
      ctx.fillStyle = x.pattern;
      ctx.fill();
    }
  }
  if (parts.length < 2) return;
  ctx.save();
  ctx.strokeStyle = i.colours.background;
  ctx.lineWidth = seamOf(l.r);
  ctx.lineCap = 'butt';
  for (const { w } of parts) {
    const a = polar(l, w.a0, l.inner);
    const b = polar(l, w.a0, l.r + 1);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.restore();
}

export function drawPie(
  i: LayerInput,
  spec: PieSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  const { ctx, colours } = i;
  const plain = i.plain === true;
  const l = pieLayout(rows, i.cssW, i.cssH, spec.donut, plain ? 'clean' : spec.style);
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
  const chip = plain || i.patterns === true;
  ctx.font = LABEL_FONT;
  const labels: { readonly label: Label; readonly ink: string }[] = [];
  const parts = rows.flatMap((x, k): Part[] => {
    const w = l.wedges[k];
    if (w === undefined || w.a1 <= w.a0) return [];
    const own =
      x.members !== null
        ? colours.categoryOther
        : x.state !== null
          ? colours.state[x.state]
          : (colours.series[seriesColourIndex(x)] ?? colours.categoryOther);
    const hit = matched === null || keysOf(x).some((key) => matched.has(key));
    const colour = hit ? own : blend(own, colours.background, colours.dimmed);
    const label = labelOf(ctx, l, w, wedgeLabel(spec, x, whole));
    const lit = l.style === 'dial' ? null : LIGHT[l.style];
    const face =
      lit === null
        ? dialFace(i, l, colour, label)
        : litFace(
            colour,
            lit.light,
            lit.deep,
            [colours.textOnTint, colours.text],
            label === null || chip ? null : lightSpan(l, label),
          );
    if (label !== null) labels.push({ label, ink: face.ink });
    return [{ w, colour, face, pattern: i.pattern?.(w.pattern) ?? null }];
  });
  if (plain) drawPlain(i, l, parts);
  else drawStyle({ ctx, l, parts, colours, dpr: i.dpr ?? 1 });
  ctx.font = LABEL_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const { label, ink } of labels) drawLabel(i, label, ink, chip);
  // The donut's hole holds the total (overflow-safe: `≥ ‹the largest part›` when the true sum
  // overflows) in figures sized to the hole, its caption `total` under them when there is room.
  if (l.room >= 1.5 * BAR_LABEL_HEIGHT) {
    const text = pieTotalText(rows, formatOf(spec.fieldFormat, OTHER_PIE_KEY, spec.unit));
    const room = 2 * l.room * 0.78;
    let px = Math.max(font.size.md, Math.min(TOTAL_MAX_PX, Math.floor(l.room * 0.46)));
    ctx.font = totalFont(px);
    const wide = ctx.measureText(text).width;
    if (wide > room && wide > 0) px = Math.max(font.size.sm, Math.floor((px * room) / wide));
    const caption = l.room >= 2 * BAR_LABEL_HEIGHT + px * 0.6;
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
