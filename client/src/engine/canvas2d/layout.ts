/** The plot rectangle of a frame (plan #58 §3.4), from the tokens; CSS px. */
import { font, size, space } from '../../styles/tokens';
import type { BarchartSpec, PlotRect, VisKind, VisSpec } from '../api';

/**
 * Canvas fonts (plan #58 Appendix A §A.3). Here rather than in `draw.ts`, which re-exports them, so
 * the e2e helpers read them without loading `StateEncoding`'s CSS module.
 */
export const AXIS_FONT = `${String(font.size.xs)}px ${font.family.mono}`;
/** The bar chart's category names and value labels: the UI sans at `font.size.sm`. */
export const BAR_FONT = `${String(font.size.sm)}px ${font.family.ui}`;
export const STAT_FONT = `${String(font.weight.semibold)} ${String(font.size.display)}px ${font.family.ui}`;

/**
 * The stat head: inset, value line, subline, gap = 8 + 40 + 20 + 4 = 72; 72 + chart-sparkline =
 * SPARK_MIN_H (104, ADR-0022). Here so the e2e specs read it without the CSS modules.
 */
export const STAT_HEAD =
  space['2'] + Math.ceil(font.size.display * font.lineHeight.tight) + space['5'] + space['1'];

/** A stat's value: this share of the tile's height, between the display size and `STAT_MAX_PX`. */
const STAT_SHARE = 0.36;
const STAT_MAX_PX = 2.5 * font.size.display;

/** The value's font size in a stat tile `h` CSS px high; the board's subline follows it in `cqh`. */
export function statValuePx(h: number): number {
  return Math.min(STAT_MAX_PX, Math.max(font.size.display, STAT_SHARE * h));
}

/** Without a trend, the middle of a stat's value as a share of the tile: room under it for its text. */
const STAT_MIDDLE = 0.44;

/** The middle of the value's line in a tile `h` CSS px high (the board's subline follows it). */
export function statValueY(h: number, trend: boolean): number {
  const top = Math.min(space['2'] + (statValuePx(h) * font.lineHeight.tight) / 2, h / 2);
  return trend ? top : Math.max(top, STAT_MIDDLE * h);
}

/** The height over the sparkline in a tile `h` CSS px high: `STAT_HEAD`, grown with the value. */
export function statHead(h: number): number {
  return STAT_HEAD + Math.round((statValuePx(h) - font.size.display) * font.lineHeight.tight);
}

/** The smallest stat frame that draws a sparkline under its value (ADR-0022): 104 CSS px. */
export const SPARK_MIN_H = size['chart-sparkline'] + 2 * font.size.display + space['2'];

/** The height of one axis label line. */
export const LABEL_HEIGHT = Math.ceil(font.size.xs * font.lineHeight.tight);

/** The height of one bar chart name or value label line (`BAR_FONT`). */
export const BAR_LABEL_HEIGHT = Math.ceil(font.size.sm * font.lineHeight.tight);

/** The event label band above the plot (ADR-0023): one label line and the gap under it. */
export const EVENT_BAND = LABEL_HEIGHT + space['1'];

/** The space under the plot: tick, padding above and below the time labels, one label line. */
export const BOTTOM = size['chart-tick'] + 2 * space['1'] + LABEL_HEIGHT;

/** A vertical bar chart's value-label band, left of the plot (ADR-0028). */
export const BAR_VALUE_BAND = 48;

/** A column of state glyphs: one label line wide and its gap (ADR-0028). */
export const GLYPH_COL = LABEL_HEIGHT + space['1'];

/**
 * The category extent of a bar chart in a `cssW` × `cssH` frame (ADR-0028, plan #173 Part 2 §3.3),
 * exactly as every engine lays it out: horizontal, the plot height; vertical, the plot width.
 */
export function categoryExtent(spec: BarchartSpec, cssW: number, cssH: number): number {
  // The drawn threshold lines (≤ 8, ADR-0022) take a glyph row (H) or column (V).
  const t = (spec.thresholds?.length ?? 0) > 0;
  const e =
    spec.orientation === 'horizontal'
      ? cssH - space['2'] - (t ? EVENT_BAND : 0) - BOTTOM
      : cssW -
        (BAR_VALUE_BAND + space['2'] + size['chart-tick']) -
        space['2'] -
        (t ? GLYPH_COL : 0);
  return Math.max(0, e);
}

/**
 * Stat fills the frame; the other kinds leave room for the value labels, the time axis and, when
 * the frame has events, the event label band above the plot (`eventBand`, ADR-0023); the
 * alert lanes take `laneBand` under it (#526 part B: the plot is that much shorter).
 */
export function layoutPlot(
  kind: VisKind,
  cssW: number,
  cssH: number,
  valueLabelW: number,
  eventBand = 0,
  laneBand = 0,
): PlotRect {
  if (
    kind === 'stat' ||
    kind === 'geomap' ||
    kind === 'pie' ||
    kind === 'gauge' ||
    kind === 'bullet'
  )
    return { x: 0, y: 0, width: cssW, height: cssH };
  const x = valueLabelW + space['2'] + size['chart-tick'];
  const y = space['2'] + eventBand;
  return { x, y, width: cssW - x - space['2'], height: cssH - y - BOTTOM - laneBand };
}

/**
 * A band of value labels that would leave the plot less than this, CSS px, isn't taken: a chart that
 * small is drawn without them (#883; the engine's `MIN_PLOT_W`).
 */
export const MIN_PLOT_WIDTH = 8;

/** The most alert lanes a line reserves under its plot (#526 part B §3.2). */
export const MAX_ALERT_LANES = 4;

/**
 * The height of the marks' row under the plot of a kind whose whole plot is cells, CSS px; 0 for the others:
 * their marks stand in the plot (#856).
 */
export const markRowOf = (kind: string): number =>
  kind === 'heatmap' || kind === 'stateTimeline' ? space['3'] : 0;

/** The kinds with a time axis, on which alerts are marked (#856). */
export const marksTime = (kind: string): boolean =>
  kind === 'line' || kind === 'bars' || markRowOf(kind) > 0;

/** Cells keep at least this height, CSS px: with less there is no band. */
export const CELLS_MIN = 48;

/**
 * The band that alert lanes reserve between the plot and the time axis (#526 part B §3.2, T27-013 (b); the
 * engine's `lane_band`): `rows × (size.alert-lane + 1) + 1` CSS px for 1–4 lanes, and the marks' row over them
 * where the plot is cells; 0 for none and for the kinds without a time axis. `room` is the plot's height
 * without the band and `least` what the cells need of it; only cells ask. Canvas 2D draws no 3D (the engine
 * reserves none there).
 */
export function laneBandOf(spec: VisSpec, room = Infinity, least = CELLS_MIN): number {
  const r = 'alerts' in spec ? spec.alerts.laneRows : 0;
  const n = r >= MAX_ALERT_LANES ? MAX_ALERT_LANES : r > 0 ? Math.floor(r) : 0;
  if (n === 0) return 0;
  const row = markRowOf(spec.kind);
  const band = row + n * (size['alert-lane'] + 1) + 1;
  return row > 0 && room - band < least ? 0 : band;
}
