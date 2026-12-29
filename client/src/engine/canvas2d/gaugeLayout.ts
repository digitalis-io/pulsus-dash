/**
 * The one bar gauge layout (ADR-0047; T22-029), used by the panel's fit (`vis/bargauge.ts`, through
 * an offscreen measure) and by the draw (`bargauge.ts`, through the layer's context), so both agree.
 *
 * Horizontal: the name column on the left, at most 40 % of the width, the names middle-fitted
 * (`distinctLabels`, T22-004); the track; a glyph slot when any row is not OK; the value column on
 * the right in the mono face (tabular digits), its width from the mono advance so that both callers
 * get the same number. Rows are `GAUGE_ROW` to `GAUGE_ROW_MAX` px apart and scroll inside the
 * viewport when they do not fit (a scrollbar gutter on the right). Vertical: one column per row,
 * `GAUGE_COL_MIN` to `GAUGE_COL_MAX` px wide, the value (and glyph) above the track and the name
 * below it, reading bottom to top (at most 40 % of the height); the cap is the columns the width
 * holds.
 */
import { font, space } from '../../styles/tokens';
import { t } from '../../i18n/t';
import { formatMark, formatOf, mappedText } from '../../vis/fieldFormat';
import { glyphState } from '../../theme/stateColours';
import type { Thresholds } from '../../vis/thresholds';
import type { BargaugeSpec, CategoryRow, PlotRect, ValueRange } from '../api';
import { unjudgedText } from './gaugeTiles';
import { BAR_LABEL_HEIGHT } from './layout';
import { distinctLabels, type Measure } from './text';

/** The least row pitch (T22-029): 24 px, 20 px in compact density. */
export const GAUGE_ROW = Object.freeze({ comfortable: 24, compact: 20 } as const);
/** The largest row pitch: rows share the cell's height up to here, then stay together. */
export const GAUGE_ROW_MAX = 44;
/** The thickest horizontal track (CSS px). */
const GAUGE_THICK_MAX = 20;
/** The least and largest column pitch (vertical). */
export const GAUGE_COL_MIN = 24;
export const GAUGE_COL_MAX = 64;
/** The LCD segment and its gap along the track (T22-030). */
export const LCD_SEGMENT = 4;
export const LCD_GAP = 2;
/** The shortest track the fit mounts (CSS px along the value axis). */
export const MIN_TRACK = 24;
/** The scrollbar gutter on the right while the rows overflow. */
export const SCROLLBAR = 4;
/** The rows the frame draws and holds as bands: all of them, up to the cap (T22-029). */
export const GAUGE_MAX_ROWS = 2000;
/** The value column's face: the mono family (tabular digits) at the bar font's size. */
export const GAUGE_VALUE_FONT = `${String(font.size.sm)}px ${font.family.mono}`;
/** The width of the glyph slot before a value (`■ `). */
export const GLYPH_SLOT = font.size.sm + space['1'];

export interface GaugeLayout {
  readonly horizontal: boolean;
  readonly n: number;
  /** The step between rows (H) or columns (V), and the track's thickness across it. */
  readonly pitch: number;
  readonly thick: number;
  /** Where rows are hit and drawn: H the scrolling rows' window, V the columns with their names. */
  readonly viewport: PlotRect;
  /** H: n × pitch, the rows' full height; V: the columns' width. */
  readonly content: number;
  /** H: how far the rows scroll (0 when they fit); V: 0. */
  readonly maxScroll: number;
  /** The track along the value axis: H x0 → x1 (left to right); V y0 → y1 (bottom to top). */
  readonly track0: number;
  readonly track1: number;
  /** H: the name column's width; V: the name band's height; 0 when the names are hidden. */
  readonly nameW: number;
  /** The visible names in row order; null = hidden. */
  readonly names: string[] | null;
  /** The glyph slot (0 when every row is OK or has no state). */
  readonly glyph: number;
  /** H: the value column's width; V: the value band's height. */
  readonly valueW: number;
}

/** A value's text in its field's format; `no data`, or its own text, for a non-finite value. */
export function gaugeValueText(r: CategoryRow, spec: BargaugeSpec): string {
  return formatMark(r.value, formatOf(spec.fieldFormat, r.key, spec.unit), t('chart.bar.noData'));
}

/** The width of `s` in `GAUGE_VALUE_FONT` from the mono advance (every caller gets this number). */
export function monoWidth(s: string): number {
  return Array.from(s).length * font.size.sm * font.advance.mono;
}

/** The most of a gauge's width that a value mapping's texts take from the track (T28-005). */
const MAPPED_SHARE = 0.3;

/** `gaugeValueText`, a mapping's text cut to `room` CSS px (at the least "…"): a number is never cut. */
export function gaugeValueIn(r: CategoryRow, spec: BargaugeSpec, room: number): string {
  const text = gaugeValueText(r, spec);
  if (
    monoWidth(text) <= room ||
    mappedText(r.value, formatOf(spec.fieldFormat, r.key, spec.unit)) === null
  )
    return text;
  const most = Math.floor(room / monoWidth('0'));
  return `${Array.from(text)
    .slice(0, Math.max(0, most - 1))
    .join('')
    .trimEnd()}…`;
}

/**
 * The room of a row's value where its text may have to be cut: H a share of the width, V its column less the glyph on
 * its left, and as much on its right, since the text stands in the middle.
 */
export const mappedRoom = (
  spec: BargaugeSpec,
  cssW: number,
  pitch: number,
  glyph: number,
): number =>
  spec.orientation === 'horizontal' ? Math.floor(MAPPED_SHARE * cssW) : pitch - 2 * glyph;

/** The room between a name and why its row is not judged (`rowWhy`), CSS px. */
export const WHY_GAP = space['1'];

/** Why a row is not judged, as it stands after a name in the name's own colour; null when it is. */
export function rowWhy(
  spec: BargaugeSpec,
  { key, state }: Pick<CategoryRow, 'key' | 'state'>,
): string | null {
  // A mapped state is one, whatever the panel's thresholds are about.
  const why = state === null ? unjudgedText(spec, key) : null;
  return why === null ? null : `· ${why}`;
}

/**
 * The widest name with, after it, why its row is not judged (#565): the words stand there where the
 * column has the room, and never cut a name.
 */
function widestName(spec: BargaugeSpec, rows: readonly CategoryRow[], measure: Measure): number {
  let widest = 0;
  for (const r of rows) {
    const why = rowWhy(spec, r);
    const more = why === null ? 0 : WHY_GAP + measure(why);
    widest = Math.max(widest, measure(r.name) + more);
  }
  return widest;
}

const hasGlyph = (r: CategoryRow): boolean => glyphState(r) !== null;

/** The rows a gauge in a `cssW` × `cssH` cell draws at most: 2 000 (H), the columns it holds (V). */
export function gaugeCap(spec: BargaugeSpec, cssW: number): number {
  if (spec.orientation === 'horizontal') return GAUGE_MAX_ROWS;
  const avail = Math.max(0, cssW - 2 * space['2']);
  return Math.min(GAUGE_MAX_ROWS, Math.floor(avail / GAUGE_COL_MIN));
}

/** The least row pitch of `spec`'s density. */
export const rowMin = (spec: BargaugeSpec): number =>
  spec.density === 'compact' ? GAUGE_ROW.compact : GAUGE_ROW.comfortable;

function horizontalLayout(
  spec: BargaugeSpec,
  rows: readonly CategoryRow[],
  cssW: number,
  cssH: number,
  measure: Measure,
): GaugeLayout {
  const n = rows.length;
  const viewport: PlotRect = {
    x: 0,
    y: space['1'],
    width: cssW,
    height: Math.max(0, cssH - 2 * space['1']),
  };
  const least = rowMin(spec);
  const pitch = Math.min(
    GAUGE_ROW_MAX,
    Math.max(least, Math.floor(viewport.height / Math.max(1, n))),
  );
  const content = n * pitch;
  const maxScroll = Math.max(0, content - viewport.height);
  const gutter = maxScroll > 0 ? SCROLLBAR + space['1'] : 0;
  let valueW = 0;
  for (const r of rows)
    valueW = Math.max(valueW, monoWidth(gaugeValueIn(r, spec, mappedRoom(spec, cssW, pitch, 0))));
  valueW = Math.ceil(valueW);
  const glyph = rows.some(hasGlyph) ? GLYPH_SLOT : 0;
  let names: string[] | null = null;
  let nameW = 0;
  if (spec.names !== 'hidden' && n > 0) {
    const widest = widestName(spec, rows, measure);
    // The names start at `space.2`; the track starts one `space.2` after the widest.
    nameW = Math.min(Math.ceil(widest) + 2 * space['2'], Math.floor(0.4 * cssW));
    names = distinctLabels(
      measure,
      rows.map((r) => r.name),
      nameW - 2 * space['2'],
    );
    if (names === null) nameW = 0;
  }
  const track0 = nameW > 0 ? nameW : space['2'];
  const track1 = cssW - space['2'] - gutter - valueW - glyph - space['2'];
  return {
    horizontal: true,
    n,
    pitch,
    thick: Math.min(GAUGE_THICK_MAX, Math.max(4, Math.round(pitch * 0.54))),
    viewport,
    content,
    maxScroll,
    track0,
    track1,
    nameW,
    names,
    glyph,
    valueW,
  };
}

function verticalLayout(
  spec: BargaugeSpec,
  rows: readonly CategoryRow[],
  cssW: number,
  cssH: number,
  measure: Measure,
): GaugeLayout {
  const n = rows.length;
  const avail = Math.max(0, cssW - 2 * space['2']);
  const pitch = Math.min(
    GAUGE_COL_MAX,
    Math.max(GAUGE_COL_MIN, Math.floor(avail / Math.max(1, n))),
  );
  const band = BAR_LABEL_HEIGHT + space['1'];
  // The names read bottom to top under their columns, in a band of at most 40 % of the height.
  let names: string[] | null = null;
  let nameW = 0;
  if (spec.names !== 'hidden' && n > 0) {
    const widest = widestName(spec, rows, measure);
    nameW = Math.min(Math.ceil(widest) + space['2'], Math.floor(0.4 * cssH));
    names = distinctLabels(
      measure,
      rows.map((r) => r.name),
      nameW - space['2'],
    );
    if (names === null) nameW = 0;
  }
  const glyph = rows.some(hasGlyph) ? GLYPH_SLOT : 0;
  const track0 = cssH - space['1'] - nameW;
  const track1 = space['1'] + band;
  return {
    horizontal: false,
    n,
    pitch,
    thick: Math.max(4, Math.round(pitch * 0.6)),
    viewport: { x: space['2'], y: 0, width: n * pitch, height: cssH },
    content: n * pitch,
    maxScroll: 0,
    track0,
    track1,
    nameW,
    names,
    glyph,
    valueW: band,
  };
}

/** The layout of `rows` in a `cssW` × `cssH` cell (`measure`: the bar font's text widths). */
export function gaugeLayout(
  spec: BargaugeSpec,
  rows: readonly CategoryRow[],
  cssW: number,
  cssH: number,
  measure: Measure,
): GaugeLayout {
  return spec.orientation === 'horizontal'
    ? horizontalLayout(spec, rows, cssW, cssH, measure)
    : verticalLayout(spec, rows, cssW, cssH, measure);
}

/** The track's length along the value axis (CSS px; ≤ 0 when there is no room). */
export const trackLength = (l: GaugeLayout): number =>
  l.horizontal ? l.track1 - l.track0 : l.track0 - l.track1;

/** The panel's thresholds as `stateOf` reads them, from the spec's steps; null without any. */
export function specThresholds(spec: BargaugeSpec): Thresholds | null {
  const lines = spec.thresholds ?? [];
  if (lines.length === 0) return null;
  return {
    direction: spec.direction ?? 'above',
    steps: lines.map((l) => ({ value: l.value, state: l.state, label: l.label })),
  };
}

/** The LCD segments a `trackPx` track holds: 4 px each with 2 px gaps. */
export const lcdCount = (trackPx: number): number =>
  Math.max(0, Math.floor((trackPx + LCD_GAP) / (LCD_SEGMENT + LCD_GAP)));

/** Segment `i`'s centre on the scale (the position whose state it takes). */
export function lcdValue(i: number, trackPx: number, scale: ValueRange): number {
  const centre = i * (LCD_SEGMENT + LCD_GAP) + LCD_SEGMENT / 2;
  return scale.min + (centre / trackPx) * (scale.max - scale.min);
}
