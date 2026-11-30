/**
 * The draw styles in Canvas 2D (T27-001; #406): a dashed or dotted stroke, the bars draw style and
 * the points, from the geometry of `vis/drawStyle.ts` (which the engine's `dash-scene::draw_style`
 * reproduces on `engine/fixtures/style-draw.json`, T27-010). Dashes are stroked with butt ends and
 * round joins; dots, lone samples and points are discs; bars are rectangles in the series colour
 * at the fill opacity (opaque without one).
 */
import type { LineStyle, PlotRect, TimeWindow, ValueRange } from '../api';
import {
  autoPointsShown,
  barRects,
  dashRuns,
  dotCentres,
  drawOf,
  loneCentres,
  seriesPath,
  showsPoints,
  strokeOf,
  type Pt,
} from '../../vis/drawStyle';
import type { Ctx2D } from './ctx';
import { withAlpha } from './palette';

/** One series to draw: its times, drawn values, stacked base (null: none), colour and alpha. */
export interface StyledSeries {
  readonly ts: Float64Array;
  readonly vs: Float64Array;
  readonly base: Float64Array | null;
  readonly colour: string;
  readonly alpha: number;
}

/** What `drawStyledSeries` draws: the style's own strokes or bars, and the points. */
export interface StyledParts {
  readonly strokes: boolean;
  readonly points: boolean;
}

/** The bars' opacity (T27-001): the fill opacity when one is set, else opaque. */
export function barAlpha(style: LineStyle): number {
  const f = style.fill;
  return f !== null && f !== 'auto' ? f.opacity / 100 : 1;
}

function discs(ctx: Ctx2D, centres: readonly Pt[], r: number, colour: string): void {
  if (centres.length === 0 || !(r > 0)) return;
  ctx.fillStyle = colour;
  ctx.beginPath();
  for (const [x, y] of centres) {
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, 2 * Math.PI);
  }
  ctx.fill();
}

/** One series in its draw style, clipped by the caller to the plot. */
export function drawStyledSeries(
  ctx: Ctx2D,
  s: StyledSeries,
  style: LineStyle,
  w: TimeWindow,
  plot: PlotRect,
  domain: ValueRange,
  parts: StyledParts,
): void {
  const d = drawOf(style);
  if (d.draw === 'bars') {
    if (!parts.strokes) return;
    ctx.fillStyle = withAlpha(s.colour, barAlpha(style) * s.alpha);
    for (const r of barRects(s.ts, s.vs, s.base, w, plot, domain, d.bar)) {
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    return;
  }
  // Points over a plain line with `auto`: decide before building the path (a dense series, the
  // common case, draws none).
  if (!parts.strokes && d.draw === 'line' && d.points === 'auto') {
    if (!autoPointsShown(s.ts, s.vs, w, plot, d.pointSize)) return;
  }
  const path = seriesPath(s.ts, s.vs, w, plot, domain);
  const colour = withAlpha(s.colour, s.alpha);
  const stroke = strokeOf(style);
  if (parts.strokes && (stroke.kind === 'dash' || stroke.kind === 'dot')) {
    if (stroke.kind === 'dash') {
      ctx.strokeStyle = colour;
      ctx.lineWidth = stroke.width;
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const run of dashRuns(path.pieces, stroke.on, stroke.off)) {
        run.forEach(([x, y], k) => {
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
      }
      ctx.stroke();
    } else {
      discs(ctx, dotCentres(path.pieces, stroke.width), stroke.width / 2, colour);
    }
    discs(ctx, loneCentres(path.pieces), stroke.width, colour);
  }
  if (parts.points && (d.draw === 'points' || showsPoints(d.points, path, d.pointSize))) {
    discs(ctx, path.points, d.pointSize / 2, colour);
  }
}
