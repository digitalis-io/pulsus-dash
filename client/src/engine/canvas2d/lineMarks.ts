/**
 * A line layer's marks on Canvas 2D: the series, group by group of axis and style (#565, T27-010;
 * `styleGroups`), in the passes the engine draws them in (T27 §4.3, ADR-0090). Each pass runs over
 * every group before the next starts, so a fill is under every stroke (ADR-0043):
 *
 * 1. the fills: every styled fill, then every automatic area (ADR-0036);
 * 2. the bars;
 * 3. the strokes and the points, group by group. Under a selection the unmatched plain lines of
 *    every group are dimmed together, one layer composited once at the start of the pass, and the
 *    matched ones come last; a hovered plain line dims the other plain ones on its axis so;
 * 4. the problem series, stroked again (#526 part B).
 *
 * A panel of one style on one axis is one group. Colour by, the threshold bands and the `scheme`
 * gradient's steps are the primary axis's: a second axis's series keep their own colour.
 */
import type { SeriesFrame } from '../../data/frames';
import type { LineStyle, PlotRect, ValueRange, VisSpec } from '../api';
import { drawOf, marksReach, replacesStroke, strokeOf } from '../../vis/drawStyle';
import { interpolationOf } from '../../vis/interpolation';
import { styleGroups, type StackedFrame, type StyleGroup } from '../../vis/style';
import { size } from '../../styles/tokens';
import { drawAreas, type AreaPaint } from './area';
import { fillEndOf, linesInScale, secondFloor, type LineAxes } from './axesLayout';
import {
  colourStrips,
  colouringOf,
  drawColouredFills,
  inBand,
  rampFillGradient,
  strokeColoured,
  type Colouring,
} from './colourBy';
import { lineColumns, type Column } from './columns';
import type { Ctx2D } from './ctx';
import type { LayerInput } from './draw';
import { drawStyledSeries, type StyledParts } from './drawStyle';
import { drawEdgeSegments } from './edgeSegments';
import {
  bandPolygons,
  bandRect,
  drawFills,
  fillFloor,
  schemeBands,
  strokeBanded,
  type SchemeBand,
} from './fill';
import { seriesColourOf, withAlpha } from './palette';
import { matchedKeys } from './selection';
import { lowerBound } from './summary';
import { thresholdDirectionOf, thresholdsOf } from './thresholdMark';

/**
 * A line's reveal (the range morph): the new series are drawn left of `x` (CSS px; Infinity: all
 * of them), with a glowing head at `x` while `head`; `prev`, the series drawn before, under them
 * at `prevAlpha` (0: not drawn), with no area.
 */
export interface LineReveal {
  readonly x: number;
  readonly head: boolean;
  readonly prev: readonly SeriesFrame[];
  readonly prevAlpha: number;
}

/** The value of `s` at time `t`, linear between its neighbouring finite samples; NaN outside. */
export function valueAt(s: SeriesFrame, t: number): number {
  const k = lowerBound(s.timestamps, t);
  const t1 = s.timestamps[k];
  const v1 = s.values[k] ?? NaN;
  if (t1 === t) return v1;
  const t0 = s.timestamps[k - 1];
  const v0 = s.values[k - 1] ?? NaN;
  if (t0 === undefined || t1 === undefined || !Number.isFinite(v0) || !Number.isFinite(v1)) {
    return NaN;
  }
  return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
}

/** Head glow discs (outer to inner): radius CSS px and opacity. */
const HEAD_GLOW: readonly (readonly [number, number])[] = [
  [10, 0.1],
  [6, 0.22],
  [3.5, 0.55],
  [2, 1],
];
/** The bright trail behind a reveal's head, CSS px. */
const HEAD_TRAIL = 28;

/** The opacity of the other series under a 2D hover's emphasis (#535; the engine's). */
export const HOVER_DIMMED = 0.6;

/** The hovered series' line width against the others' (#535; the engine's). */
export const HOVER_WIDTH_SCALE = 1.5;

/** A scratch canvas and its context (ADR-0032). */
export interface DimScratch {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: Ctx2D;
}

/** The scratch released to 0×0 (its memory freed), unless it already is. */
export function releaseScratch(sc: DimScratch | null | undefined): void {
  if (sc === null || sc === undefined) return;
  if (sc.canvas.width !== 0) sc.canvas.width = 0;
  if (sc.canvas.height !== 0) sc.canvas.height = 0;
}

/** A reveal's glowing heads and bright trail over the new series, at `rv.x`. */
function drawRevealHeads(
  i: LayerInput,
  shown: readonly SeriesFrame[],
  plot: PlotRect,
  y: (v: number) => number,
  colourOf: (s: SeriesFrame) => string,
  rv: LineReveal,
): void {
  const { ctx } = i;
  const t = i.window.fromMs + ((rv.x - plot.x) / plot.width) * (i.window.toMs - i.window.fromMs);
  ctx.save();
  ctx.beginPath();
  ctx.rect(rv.x - HEAD_TRAIL, 0, HEAD_TRAIL, i.cssH);
  ctx.clip();
  // The trail: each series again, wider and translucent, just behind the head.
  ctx.globalAlpha = 0.45;
  for (const s of shown) {
    const cols = lineColumns(s.timestamps, s.values, i.window, plot);
    drawLineSeries(ctx, cols, plot, y, colourOf(s), size['chart-line'] + 1.5);
  }
  ctx.restore();
  for (const s of shown) {
    const v = valueAt(s, t);
    if (!Number.isFinite(v)) continue;
    const cy = y(v);
    if (!(cy >= plot.y - 2 && cy <= plot.y + plot.height + 2)) continue;
    for (const [r, a] of HEAD_GLOW) {
      ctx.fillStyle = withAlpha(colourOf(s), a);
      ctx.beginPath();
      ctx.arc(rv.x, cy, r, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

/** Runs `marks` clipped to the plot when the value axis is manual (#93), else as is. */
export function clipped(i: LayerInput, plot: PlotRect, marks: () => void): void {
  if (i.valueRange === null) {
    marks();
    return;
  }
  const { ctx } = i;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  marks();
  ctx.restore();
}

/**
 * One line series: per drawn column a vertex at its first and at its last value, one 1-px span per
 * NaN-free run of a dense column, and a dot for a lone sample no join reaches. The join from the
 * previous drawn column's last to this one's first breaks only where a NaN lies between them
 * (`gapLead`), and the line breaks inside a column only at a NaN between its first and last
 * (`gapInner`): the engine's rule (#282 Part 2b §4.2, A.15.2).
 */
export function drawLineSeries(
  ctx: Ctx2D,
  cols: readonly (Column | null)[],
  plot: PlotRect,
  y: (v: number) => number,
  colour: string | CanvasGradient,
  lineWidth: number,
): void {
  ctx.fillStyle = colour;
  for (const c of cols) {
    if (c === null || c.count <= 1) continue;
    for (const r of c.runs) {
      const top = y(r.max);
      ctx.fillRect(plot.x + c.x, top, 1, Math.max(1, y(r.min) - top));
    }
  }
  ctx.strokeStyle = colour;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  const dots: Column[] = [];
  // Columns without a sample are skipped: the path joins the nearest drawn columns.
  const drawn = cols.filter((c): c is Column => c !== null);
  drawn.forEach((c, k) => {
    const next = drawn[k + 1];
    const joinIn = k > 0 && !c.gapLead;
    const joinOut = next !== undefined && !next.gapLead;
    const vx = plot.x + c.x + 0.5;
    if (!joinIn && !joinOut && c.count === 1) {
      dots.push(c);
      return;
    }
    if (joinIn) ctx.lineTo(vx, y(c.first));
    else ctx.moveTo(vx, y(c.first));
    if (c.gapInner) ctx.moveTo(vx, y(c.last));
    else ctx.lineTo(vx, y(c.last));
  });
  ctx.stroke();
  for (const c of dots) {
    ctx.beginPath();
    ctx.arc(plot.x + c.x + 0.5, y(c.last), lineWidth, 0, 2 * Math.PI);
    ctx.fill();
  }
}

const ALL_PARTS: StyledParts = { strokes: true, points: true };
const POINTS_ONLY: StyledParts = { strokes: false, points: true };

/**
 * The series of `st` in the draw style of `style` (T27-001, `drawStyle.ts`), each at `alphaOf` of its
 * colour, clipped to the plot's sides, and over and under it as far as they stand out from a value at
 * the edge of the axis (#883); at the plot where a pin or a hard limit fixes an axis (`valueRange`).
 * `floor`: where bars stand, if not on `domain`'s own.
 */
function styledMarks(
  i: LayerInput,
  plot: PlotRect,
  domain: ValueRange,
  st: StackedFrame,
  style: LineStyle,
  colourOf: (s: SeriesFrame) => string,
  alphaOf: (s: SeriesFrame) => number,
  parts: StyledParts,
  floor: number | undefined,
): void {
  const { ctx } = i;
  const reach = i.valueRange === null ? marksReach(style) : 0;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y - reach, plot.width, plot.height + 2 * reach);
  ctx.clip();
  st.series.forEach((s, k) => {
    const ss = {
      ts: s.timestamps,
      vs: s.values,
      base: st.bases[k] ?? null,
      colour: colourOf(s),
      alpha: alphaOf(s),
    };
    drawStyledSeries(ctx, ss, style, i.window, plot, domain, parts, floor);
  });
  ctx.restore();
}

/**
 * ADR-0032: the unmatched series, drawn by the unchanged `drawLineSeries` at alpha 1 onto the
 * scratch at the layer's device size (cleared under identity first; drawn under the DPR transform
 * and the layer's own conditional clip, inside one `save`/`restore`), then composited once onto
 * the layer at `dimmed` under identity, inside `save`/`restore`, so later marks keep the DPR
 * transform and alpha 1.
 */
function drawDimmed(
  i: LayerInput,
  sc: DimScratch,
  plot: PlotRect,
  draw: (ctx: Ctx2D) => void,
  alpha: number,
): void {
  const dpr = i.dpr ?? 1;
  const w = Math.max(0, Math.round(i.cssW * dpr));
  const h = Math.max(0, Math.round(i.cssH * dpr));
  if (sc.canvas.width !== w) sc.canvas.width = w;
  if (sc.canvas.height !== h) sc.canvas.height = h;
  const s = sc.ctx;
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.clearRect(0, 0, w, h);
  s.save();
  s.setTransform(dpr, 0, 0, dpr, 0, 0);
  s.globalAlpha = 1;
  clipped({ ...i, ctx: s }, plot, () => {
    draw(s);
  });
  s.restore();
  const ctx = i.ctx;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = alpha;
  ctx.drawImage(sc.canvas, 0, 0);
  ctx.restore();
}

/** What `drawLineMarks` draws: the series as drawn on the primary axis's mapping. */
export interface LineMarks {
  readonly st: StackedFrame;
  readonly plot: PlotRect;
  readonly y: (v: number) => number;
  /** The primary axis's domain in its scale units, and its auto domain in data units (T30-002). */
  readonly domain: ValueRange;
  readonly auto: ValueRange;
  readonly ax: LineAxes | undefined;
  /** Another list of series as drawn on these axes (the range morph's previous ones). */
  readonly drawn: (series: readonly SeriesFrame[]) => StackedFrame;
}

/** One group of axis and style, with its series as drawn. */
interface Drawn extends StyleGroup {
  readonly frame: StackedFrame;
  /** The style draws its own shapes in place of the solid line. */
  readonly styled: boolean;
  /** The solid line's width. */
  readonly width: number;
}

/** The members `idx` of `st`; `st` itself when they are all of it. */
function part(st: StackedFrame, idx: readonly number[]): StackedFrame {
  if (idx.length === st.series.length) return st;
  const pick = <T>(xs: readonly T[], none: T): T[] => idx.map((k) => xs[k] ?? none);
  return {
    ...st,
    series: idx.flatMap((k) => st.series[k] ?? []),
    bases: pick(st.bases, null),
    raw: pick(st.raw, new Float64Array(0)),
  };
}

/** The groups of `st` in drawing order (`styleGroups`). */
function groupsOf(spec: VisSpec, st: StackedFrame): Drawn[] {
  const keys = st.series.map((s) => s.key);
  return styleGroups(spec, keys).map((g) => {
    const stroke = strokeOf(g.style);
    return {
      ...g,
      frame: part(st, g.series),
      styled: replacesStroke(g.style),
      width: stroke.kind === 'solid' ? stroke.width : size['chart-line'],
    };
  });
}

const full = (): number => 1;

/** A line layer's marks between its axes and its selection band (see the module comment). */
export function drawLineMarks(i: LayerInput, m: LineMarks): void {
  const { st, plot, y, domain, ax } = m;
  const { ctx } = i;
  const shown = st.series;
  const matched = matchedKeys(
    i.selection,
    shown.map((s) => s.key),
  );
  const colourOf = (s: SeriesFrame): string => i.colours.series[seriesColourOf(i.spec, s)] ?? '';
  const groups = groupsOf(i.spec, st);
  const primary = groups[0]?.side ?? 'left';
  // On modelled axes (T27-006) the bands' rows are the thresholds in scale units, the ramp's rows
  // its domain's data values on the axis (T30-002: the ramp follows the axis's scale).
  const lines = ax === undefined ? thresholdsOf(i.spec) : linesInScale(thresholdsOf(i.spec), ax);
  // T30-004: the 2D view's colour source (series, the value ramp or the threshold bands).
  const colouring = colouringOf(
    i.spec,
    plot,
    domain,
    m.auto,
    i.colours,
    ax === undefined ? undefined : { lines, row: ax.yData },
  );
  const strips = colourStrips(colouring, plot, i.colours.state);
  const colouringFor = (g: Drawn): Colouring =>
    g.side === primary ? colouring : { kind: 'series' };
  const stripsFor = (g: Drawn): typeof strips => (g.side === primary ? strips : null);
  // T27-003: a `scheme` fill with thresholds strokes each band of its lines in its step's state
  // colour too, cut at the same threshold rows as the fill.
  const schemes = schemeBands(lines, thresholdDirectionOf(i.spec), plot, domain);
  const bandsFor = (g: Drawn): readonly SchemeBand[] | null => {
    const f = g.style.fill;
    const own = f !== null && f !== 'auto' && f.gradient === 'scheme';
    return own && g.side === primary && colouring.kind === 'series' ? schemes : null;
  };
  // The range morph: the series drawn before under the new ones, which are drawn left of the
  // sweep (with their area).
  const rv = matched === null && i.reveal !== undefined && i.reveal !== null ? i.reveal : null;
  // #535: the hovered series, unless a selection dims or its style replaces the stroke.
  const over =
    matched === null && i.emphasis !== undefined && i.emphasis !== null
      ? groups.find((g) => !g.styled && g.frame.series.some((s) => s.key === i.emphasis))
      : undefined;
  const hovered = over === undefined ? null : (i.emphasis ?? null);
  // The series that stay lit: the selection's matched ones, else the hovered one; the other plain
  // lines (the hover's: on its axis) are dimmed.
  const lit = matched ?? (hovered === null ? null : new Set([hovered]));
  const dims = (g: Drawn): boolean =>
    !g.styled && lit !== null && (over === undefined || g.side === over.side);
  const dimAlpha = matched === null ? HOVER_DIMMED : i.colours.dimmed;
  const dimOf = (s: SeriesFrame): number =>
    matched === null || matched.has(s.key) ? 1 : i.colours.dimmed;
  if (lit === null) releaseScratch(i.scratch);

  /** The row the fills of `g` end at (T27-003): a stack's paint still runs to the plot's floor. */
  const floorOf = (g: Drawn): number =>
    g.style.stack !== null
      ? plot.y + plot.height
      : fillFloor(fillEndOf(ax, domain, g.side === primary), plot, domain);

  /** The marks of a styled group (`parts`: its strokes or bars, and its points). */
  const marks = (
    g: Drawn,
    alphaOf: (s: SeriesFrame) => number,
    parts: StyledParts,
    frame = g.frame,
    plainColour = false,
  ): void => {
    const draw = (of: (s: SeriesFrame) => string): void => {
      // The bars of the other axis stand on its own 0, not on the primary's.
      const floor = ax === undefined || g.side === primary ? undefined : secondFloor(ax);
      styledMarks(i, plot, domain, frame, g.style, of, alphaOf, parts, floor);
    };
    const cut = stripsFor(g);
    const bands = parts.strokes ? bandsFor(g) : null;
    if (plainColour) draw(colourOf);
    else if (cut !== null) {
      // T30-004: each strip of the plot in its band's or the ramp's colour.
      for (const k of cut) {
        inBand(ctx, plot, k.band, () => {
          draw(() => k.colour);
        });
      }
    } else if (bands === null || bands.length < 2) draw(colourOf);
    else {
      for (const b of bands) {
        ctx.save();
        ctx.beginPath();
        bandRect(ctx, plot, b);
        ctx.clip();
        const c = b.state === null ? null : i.colours.state[b.state];
        draw(c === null ? colourOf : () => c);
        ctx.restore();
      }
    }
  };
  /** One plain line, on to the samples past the edges (clipped): a point gliding in enters along
   * its segment. `banded` false: the paint alone (the focus underlay's). */
  const line = (
    to: Ctx2D,
    g: Drawn,
    s: SeriesFrame,
    colour: string,
    width: number,
    banded = true,
  ): void => {
    const cols = lineColumns(s.timestamps, s.values, i.window, plot);
    const stroke = (c: string | CanvasGradient): void => {
      drawLineSeries(to, cols, plot, y, c, width);
      drawEdgeSegments(to, s, i.window, plot, y, c, width);
    };
    const by = colouringFor(g);
    if (by.kind !== 'series' && banded) {
      strokeColoured(to, by, plot, colour, i.colours.state, stroke);
    } else strokeBanded(to, banded ? bandsFor(g) : null, plot, colour, i.colours.state, stroke);
  };
  const points = (g: Drawn, alphaOf: (s: SeriesFrame) => number, frame = g.frame): void => {
    if (drawOf(g.style).points !== 'never') marks(g, alphaOf, POINTS_ONLY, frame);
  };

  if (rv !== null && rv.prevAlpha > 0) {
    const was = groupsOf(i.spec, m.drawn(rv.prev));
    const bars = was.filter((g) => drawOf(g.style).draw === 'bars');
    for (const g of [...bars, ...was.filter((x) => !bars.includes(x))]) {
      if (g.styled) {
        marks(g, () => rv.prevAlpha, ALL_PARTS, g.frame, true);
        continue;
      }
      clipped(i, plot, () => {
        ctx.globalAlpha = rv.prevAlpha;
        for (const s of g.frame.series) {
          const cols = lineColumns(s.timestamps, s.values, i.window, plot);
          drawLineSeries(ctx, cols, plot, y, colourOf(s), g.width);
        }
        ctx.globalAlpha = 1;
      });
    }
  }
  const sweeping = rv !== null && rv.x < plot.x + plot.width;
  if (sweeping) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, Math.max(0, rv.x), i.cssH);
    ctx.clip();
  }

  // Pass 1: the styled fills, then the automatic areas.
  for (const g of groups) {
    const { fill } = g.style;
    // T27-003: every series filled from its base (T27-004) or from zero (`floorOf`); under a selection the
    // unmatched fills dim with their lines. The bars draw style takes the opacity as its own.
    if (fill === 'auto' || fill === null || drawOf(g.style).draw === 'bars') continue;
    const floor = floorOf(g);
    const fills = g.frame.series.map((s, k) => ({
      polys: bandPolygons(
        s.timestamps,
        s.values,
        g.frame.bases[k] ?? null,
        i.window,
        plot,
        domain,
        interpolationOf(g.style),
        floor,
      ),
      colour: colourOf(s),
      alphaMul: dimOf(s),
      floor,
    }));
    const scheme = {
      lines,
      direction: thresholdDirectionOf(i.spec),
      state: i.colours.state,
    };
    const by = colouringFor(g);
    if (by.kind === 'value' || by.kind === 'thresholds') {
      drawColouredFills(ctx, fill, fills, plot, domain, by, scheme);
    } else {
      // The steps are the primary axis's: `scheme` on the other fades as `opacity`.
      const own = g.side !== primary && fill.gradient === 'scheme';
      drawFills(ctx, own ? { ...fill, gradient: 'opacity' } : fill, fills, plot, domain, scheme);
    }
  }
  // ADR-0036's area is the plain line's: no area under bars, points only or no stroke. Under a
  // colour source its paint is the ramp's or each band's (T30-004).
  for (const g of groups) {
    if (g.style.fill !== 'auto' || g.styled) continue;
    const floor = floorOf(g);
    const areas = (of: (s: SeriesFrame) => string, paint?: AreaPaint): void => {
      const list = { series: g.frame.series, of: shown.length };
      drawAreas(ctx, i.spec, i.selection, list, i.window, plot, domain, of, paint, floor);
    };
    const by = colouringFor(g);
    if (by.kind === 'value') {
      areas(colourOf, (top) => rampFillGradient(ctx, by, plot, top, 0, floor));
    } else if (by.kind === 'thresholds') {
      for (const b of by.bands) {
        const c = i.colours.state[b.state];
        inBand(ctx, plot, b, () => {
          areas(() => c);
        });
      }
    } else {
      areas(colourOf);
    }
  }

  // Pass 2: the bars (unmatched ones dimmed in place).
  const strokes = groups.filter((g) => drawOf(g.style).draw !== 'bars');
  for (const g of groups) if (!strokes.includes(g)) marks(g, dimOf, ALL_PARTS);

  // Pass 3: ADR-0032: the unlit plain lines dimmed together, one layer composited once.
  const dimmed = strokes.filter(dims);
  const unlit = (to: Ctx2D): void => {
    for (const g of dimmed) {
      for (const s of g.frame.series) {
        if (lit?.has(s.key) !== true) line(to, g, s, colourOf(s), g.width);
      }
    }
  };
  if (dimmed.length > 0) {
    if (i.scratch !== null && i.scratch !== undefined) {
      drawDimmed(i, i.scratch, plot, unlit, dimAlpha);
    } else {
      // No scratch (no frame): each other series dimmed.
      clipped(i, plot, () => {
        ctx.globalAlpha = dimAlpha;
        unlit(ctx);
        ctx.globalAlpha = 1;
      });
    }
  }
  for (const g of strokes) {
    if (dimmed.includes(g)) continue;
    // T27-001: the dashes, dots or points in place of the line, else the line and its points.
    if (g.styled) marks(g, dimOf, ALL_PARTS);
    else {
      clipped(i, plot, () => {
        for (const s of g.frame.series) line(ctx, g, s, colourOf(s), g.width);
      });
      points(g, dimOf);
    }
  }
  clipped(i, plot, () => {
    for (const g of dimmed) {
      for (const s of g.frame.series) {
        if (lit?.has(s.key) !== true) continue;
        if (matched === null) {
          // #535: the hovered series over them, wider.
          line(ctx, g, s, colourOf(s), g.width * HOVER_WIDTH_SCALE);
          continue;
        }
        // T25-006, ADR-0025 decision 4: each selected series over a focus underlay 4 px wider.
        line(ctx, g, s, i.colours.focus, g.width + 4, false);
        line(ctx, g, s, colourOf(s), g.width);
      }
    }
  });
  for (const g of dimmed) points(g, dimOf);

  // Pass 4: T27-009 (c), #526 part B §3.2: the problem series stroked again over every other
  // series, on their drawn geometry (stack tops, their own style and points), unless a selection
  // or a hover emphasises; no fill is drawn again. Never over a transient frame: a range morph's
  // sweep or a crossfade (any reveal).
  const problem = (i.spec.kind === 'line' ? i.spec.alerts?.problem : undefined) ?? [];
  if (problem.length > 0 && lit === null && rv === null) {
    const keys = new Set(problem);
    for (const g of groups) {
      const idx = g.frame.series.flatMap((s, k) => (keys.has(s.key) ? [k] : []));
      if (idx.length === 0) continue;
      const sub = part(g.frame, idx);
      if (g.styled) marks(g, full, ALL_PARTS, sub);
      else {
        clipped(i, plot, () => {
          for (const s of sub.series) line(ctx, g, s, colourOf(s), g.width);
        });
        points(g, full, sub);
      }
    }
  }
  if (sweeping) {
    ctx.restore();
    if (rv.head) drawRevealHeads(i, shown, plot, y, colourOf, rv);
  }
}
