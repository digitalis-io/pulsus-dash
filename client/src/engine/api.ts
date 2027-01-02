/**
 * The chart frame seam (ADR-0014 §3, amended by ADR-0019, ADR-0020, ADR-0022, ADR-0023, ADR-0025, ADR-0027, ADR-0028, ADR-0044, ADR-0045, ADR-0047, ADR-0051 and ADR-0056). Every chart is drawn by a `ChartEngine`
 * through this interface only: the interim Canvas 2D engine now, the Rust/WASM engine later (#68), which changes
 * only `engine/index.ts`. Specs and data are validated values, never code. Events report what the
 * engine saw; the application owns the Context and the URL (ADR-0014 §2).
 */
import type { Coverage, FrameData } from '../data/frames';
import type { Unit } from '../i18n/format';
export type {
  CategoryRow,
  Coverage,
  FrameData,
  SeriesFrame,
  HeatmapFrame,
  HistogramFrame,
  ScalarFrame,
  StatTile,
} from '../data/frames';
export type { Unit } from '../i18n/format';

export type ThemeName = 'dark' | 'light';
/**
 * I3 adds `pie` (T22, #175); ADR-0027 the geomap; ADR-0041 the state timeline (T21 §5); ADR-0047
 * the bar gauge; ADR-0045 the histogram (T21 §5); ADR-0057 the gauge and the bullet.
 */
export type VisKind =
  | 'line'
  | 'bars'
  | 'heatmap'
  | 'stat'
  | 'barchart'
  | 'pie'
  | 'geomap'
  | 'stateTimeline'
  | 'bargauge'
  | 'histogram'
  | 'gauge'
  | 'bullet';
/**
 * How a frame moves to a new time window: the range morph, an instant cut, or a refresh's follow
 * (the window moved forward at the same width: the camera glides there once its data is in).
 */
export type TimeMotion = 'morph' | 'cut' | 'follow';
export interface TimeWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** A value-axis range in data units; `min < max`, both finite. */
export interface ValueRange {
  readonly min: number;
  readonly max: number;
}

export type ThresholdState = 'watch' | 'degraded' | 'failing';

/** A time region resolved to absolute ms (T27 §5 `RegionBand`). */
export interface RegionBand {
  readonly id: string;
  readonly label: string;
  readonly fromMs: number;
  readonly toMs: number;
}

/**
 * What colours a line in one view (T30-001, ADR-0056). `seriesThresholds` (3D; owner decision
 * 2026-12-01): the series colours in the base band, each threshold's state colour above it.
 */
export type ColourSource = 'series' | 'value' | 'thresholds' | 'seriesThresholds';

/**
 * The colour source of each view, resolved by the main thread (`vis/colourBy.ts`), and the value
 * axis it applies to (the other keeps series colours). In 3D, too, `series` is the legend's colours.
 */
export interface ColourBy {
  readonly d2: ColourSource;
  readonly d3: ColourSource;
  readonly axis: 'left' | 'right';
}

/** A frame's 3D view (ADR-0044, #69 Part 1): whether it can go 3D, its view and the morph's p. */
export interface View3dState {
  /** False on Canvas 2D: the button is disabled with "3D needs the GPU engine" (T27-012). */
  readonly available: boolean;
  readonly view: '2d' | '3d';
  /** The morph's linear progress: 0 in 2D, 1 in 3D. */
  readonly p: number;
  /** The 3D look (owner decision 2026-11-30): the oblique waterfall or the perspective floor. */
  readonly style?: 'waterfall' | 'perspective';
}

/** A horizontal threshold on the value axis (T02-009: the default axis; ADR-0022). */
export interface ThresholdLine {
  /** Data units; a non-finite value is not drawn. */
  readonly value: number;
  readonly state: ThresholdState;
  /** Display text, drawn after the state glyph; plain text, never markup. */
  readonly label: string;
}

/**
 * A series' fill (T27-003): `'auto'` is the ADR-0036 picture (`area`); null draws none (forced
 * colours, reduced transparency); a value fills every shown series at `opacity` (0–100), flat,
 * fading to the floor (`opacity`), shifting its hue (`hue`) or in each threshold step's state
 * colour (`scheme`).
 */
export type FillStyle =
  | 'auto'
  | null
  | {
      readonly opacity: number;
      readonly gradient: 'none' | 'opacity' | 'hue' | 'scheme';
    };

/**
 * A stack (T27-004): `normal` adds values, `percent` their shares; per `group` (1–40 chars). Under `band` nothing adds up:
 * each series of the group is filled as far as its first one (T07-044, a range).
 */
export interface StackStyle {
  readonly mode: 'normal' | 'percent' | 'band';
  readonly group: string;
}

/** How a series is drawn (T27-001): a stroke, one bar per sample, or points only. */
export type DrawStyle = 'line' | 'bars' | 'points';

/** A stroke's pattern (T27-001): `[on, off]` CSS px dashes, `'dot'` round dots, null solid. */
export type DashStyle = readonly [number, number] | 'dot' | null;

/** When a line draws its points (T27-001). */
export type PointsMode = 'auto' | 'always' | 'never';

/** The bars draw style's bar (T27-001): `width` of the step (0.1–1), aligned to the sample time. */
export interface BarStyle {
  readonly width: number;
  readonly align: 'before' | 'centre' | 'after';
}

/**
 * How a line joins its drawn columns (T27-002): straight, monotone cubic (Fritsch–Carlson, never
 * past a local extreme), or held as steps (`stepAfter` holds each value to the next sample,
 * `stepBefore` holds the next value from the previous sample).
 */
export type Interpolation = 'linear' | 'smooth' | 'stepBefore' | 'stepAfter';

/**
 * What a line draws at a missing value, a NaN (T27-002): a gap (ADR-0036 decision 3), a bridge over
 * a NaN run whose bracketing samples are less than `belowMs` apart (null: always), or 0 (the
 * tooltip reads "no value").
 */
export type NullsStyle =
  { readonly mode: 'gap' | 'zero' } | { readonly mode: 'connect'; readonly belowMs: number | null };

/**
 * The resolved style of a line's series (T27 §5, ADR-0043): the fill and the stack of T27 I-1
 * (#405); the draw style, width, dash, points, negative-Y and bar of T27 I-2 (#406); the
 * interpolation, nulls and break-above of T27 I-3 (#407); the axis of T27 I-4 (#408). The draw
 * members are optional on the seam: absent is today's picture (a solid `chart-line` stroke, linear
 * joins, gaps at NaN, no points, no transform, the left axis).
 */
export interface LineStyle {
  readonly fill: FillStyle;
  readonly stack: StackStyle | null;
  /** Absent = `line`. */
  readonly draw?: DrawStyle;
  /** CSS px, 0–10 (0 draws no stroke); absent = the `chart-line` token. */
  readonly width?: number;
  /** Absent = solid. */
  readonly dash?: DashStyle;
  /** Absent = `never` (a board panel resolves its default, `auto`). */
  readonly points?: PointsMode;
  /** The points' diameter, CSS px (1–40); absent = 5. */
  readonly pointSize?: number;
  /** Draw −v (T27-005); hover, legend, table and CSV keep v. Absent = false. */
  readonly negateY?: boolean;
  /** Absent = 0.8 of the step, centred. */
  readonly bar?: BarStyle;
  /** Absent = `linear`. */
  readonly interpolation?: Interpolation;
  /** Absent = `gap`. */
  readonly nulls?: NullsStyle;
  /** Break a join between finite samples further apart than this, ms; absent or null = never. */
  readonly gapAboveMs?: number | null;
}

/** A value axis's scale (T27-006): linear, log base 2 or 10, or symlog with threshold c > 0. */
export type AxisScale =
  | { readonly kind: 'linear' }
  | { readonly kind: 'log'; readonly base: 2 | 10 }
  | { readonly kind: 'symlog'; readonly linearThreshold: number };

/**
 * A line's Y axis (T27 §5 `AxisSpec`, T27-006): one type for both renderers, the side and label of
 * #69 Part 1's per-group axes with the scale, limits, decimals and placement of #408. Its scale (absent
 * = linear), the soft limits that widen the auto domain only, the hard limits that fix it (values
 * outside are clipped, with the note "K values outside the fixed range"), the label drawn level
 * above its tick labels, the tick labels' decimals (absent or null: the unit's three significant
 * digits) and its placement (`hidden`: no tick band; absent = `auto`). Data units; an absent member
 * is its default.
 */
/**
 * A field's value format on the seam (ADR-0071, #421, T28-003): its unit, fixed fraction digits
 * (null: the unit's three significant digits) and the text of a missing value (null: the
 * surface's own).
 */
export interface FieldFormat {
  readonly unit: Unit;
  readonly decimals: number | null;
  readonly noValue: string | null;
  /** What its values show in place of the number (T28-005); absent: none. */
  readonly mappings?: readonly FieldMapping[];
}

/** What a `FieldMapping` matches (board spec v43): exactly the members of its kind, checked when it is stored. */
export interface FieldMatch {
  readonly kind: 'value' | 'range' | 'text' | 'regex';
  readonly value?: number;
  readonly gt?: number;
  readonly gte?: number;
  readonly lt?: number;
  readonly lte?: number;
  readonly text?: string;
  readonly pattern?: string;
}
/** What one of a field's values shows (VIZ-141): a text, a colour or both. The first of a list that matches counts. */
export interface FieldMapping {
  readonly match: FieldMatch;
  readonly text?: string;
  readonly colour?: {
    readonly role: 'state' | 'series';
    readonly state?: HealthState;
    readonly index?: number;
  };
}
/** Field formats by series or tile key. */
export type FieldFormats = Readonly<Record<string, FieldFormat>>;

/** A threshold band on a gauge's or bullet's scale (ADR-0057, T22-032): `ok` below the steps. */
export interface GaugeRange {
  readonly from: number;
  readonly to: number;
  readonly state: 'ok' | ThresholdState;
}

/** A tile or bar on a scale of its own (#565, T22-028, T22-032): a unit, a min or a max of its own. */
export interface TileScale {
  /** Finite, min < max. */
  readonly scale: ValueRange;
  /** Its threshold bands, in order; a bar gauge has none (its steps are ticks). */
  readonly ranges: readonly GaugeRange[];
  /** False: thresholds or a target are set, and don't apply to this value. It has no state. */
  readonly judged: boolean;
  /** Its steps where they aren't the panel's (T28-003): thresholds of its own, or percents of its own limits. */
  readonly thresholds?: readonly ThresholdLine[];
  readonly direction?: 'above' | 'below';
  /** The panel's target isn't about it, whether thresholds judge it or not. */
  readonly noTarget?: true;
  /** Not judged since the thresholds set for it are percents, and nobody knows its limits (T28-003). */
  readonly noThresholds?: true;
}
/** Own scales by tile or row key; a key that is absent is on the spec's `scale`. */
export type TileScales = Readonly<Record<string, TileScale>>;

export interface AxisSpec {
  readonly side: 'left' | 'right';
  /** The tick labels' unit (ADR-0071, #421); absent = the spec's `unit`. */
  readonly unit?: Unit;
  readonly label?: string;
  readonly scale?: AxisScale;
  readonly softMin?: number | null;
  readonly softMax?: number | null;
  readonly min?: number | null;
  readonly max?: number | null;
  readonly decimals?: number | null;
  readonly placement?: 'auto' | 'hidden';
}

/**
 * A series' entry in `seriesStyle` (T27 §5, T28 §5; #565, ADR-0090): the axis it is drawn on, and
 * its own style when an override sets one, complete (resolved by the host over what the series is
 * drawn with otherwise). Without `own` a series on the left, or on the only axis in use, takes the
 * spec's `style`; one on the right beside left ones is a plain line (`plainOf`, `vis/style.ts`).
 */
export interface SeriesStyle {
  /** `hidden` draws on the left scale; absent = `left`. */
  readonly axis?: 'left' | 'right' | 'hidden';
  readonly own?: LineStyle;
  /**
   * 0..7, or `OTHER_COLOUR`: the colour it is drawn in, before its level's and its key's: one of its own (T28-004), or the one it took
   * where another series has its usual one (ADR-0095). It makes no style of its own.
   */
  readonly colour?: number;
}

/**
 * How a pie looks (T22 §4.2, owner decision 2026-12-27): flat parts with fine gaps (`clean`), a
 * bright ring with a scale around it (`dial`, the default), one raised ring (`raised`), or a solid
 * ring seen from above (`3d`, T22-001).
 */
export type PieStyle = 'clean' | 'dial' | 'raised' | '3d';

/**
 * A pie or donut of reduced parts (T22 §5.1, ADR-0028 as amended by #175): one wedge per
 * `categories` row, in data order, clockwise from 12 o'clock; at most 6 rows, each ≥ 0, the
 * `other (n)` aggregate last. The panel's guard (T22-009) has already turned anything else into a
 * bar chart.
 */
export interface PieSpec {
  readonly kind: 'pie';
  readonly title: string;
  readonly unit: Unit;
  /** A ring, its hole sized by the style. */
  readonly donut: boolean;
  /** Absent: `dial`. Forced colours draw every style as a plain `clean`. */
  readonly style?: PieStyle;
  /** The text on each wedge that has room for it. */
  readonly labels: 'percent' | 'value' | 'name' | 'none';
  /** n/a on a pie (T22 §4.3): accepted and drawn as nothing. */
  readonly ghost: boolean;
  readonly anomaly: boolean;
  /**
   * Each slice's format by key (#565, ADR-0071), and under the aggregate's key (`other:pie`) that of
   * `other (n)` and of the total; absent, or a key absent, = `unit`, 3 digits.
   */
  readonly fieldFormat?: FieldFormats;
}

/**
 * A stat (ADR-0022, ADR-0051; T22 §5.1). Absent keys draw as before: the value alone in the text
 * colour, its sparkline in the series colour.
 */
export interface StatSpec {
  readonly kind: 'stat';
  readonly title: string;
  /** What a tile without a state takes its own colour from, where the title can change; absent = `title`. */
  readonly colourOf?: string;
  readonly unit: Unit;
  /** The board option (T22 §5.1): `none` draws the value alone; absent = `sparkline`. */
  readonly graphMode?: 'sparkline' | 'none';
  /**
   * The tile colour (T22 §4.2): `value` a non-OK value in its state's text colour,
   * `background` the tile in its state colour at 20 % alpha, `none` neither; a non-OK tile's
   * glyph always shows. Absent = `value`.
   */
  readonly colourMode?: 'value' | 'background' | 'none';
  /**
   * Whether a value of the panel can have a state, by thresholds or by a value mapping, whatever the states are now:
   * the grid keeps the room of a problem's glyph (T22-004). Absent = no.
   */
  readonly states?: boolean;
  /** What a tile shows (T22-004): absent or `auto` = the value alone for one tile, else value and name. */
  readonly textMode?: 'auto' | 'value' | 'valueAndName' | 'name';
  /** The tile grid (T22 §5.1): `auto` ⌈√n⌉ columns, `horizontal` one row, `vertical` one column. */
  readonly orientation?: 'auto' | 'horizontal' | 'vertical';
  /** Every sparkline's value axis (`resolveBounds` of `options.min`/`max`); absent = each its own. */
  readonly valueRange?: ValueRange;
  /** The baseline run's offset (T22-012), for the tile tooltip's `<b> 1 d ago`; absent = no run. */
  readonly baselineOffset?: '1h' | '1d' | '7d' | '28d';
  /** The baseline run is still out, or failed (#828): the tiles keep the room of their deltas. */
  readonly comparison?: 'out' | 'failed';
  /** Each tile's format by key (ADR-0071, #421); absent, or a key absent, = `unit`, 3 digits. */
  readonly fieldFormat?: FieldFormats;
  /** A tile's sparkline axis by key where a field sets min or max (#421); else `valueRange`. */
  readonly tileRange?: Readonly<Record<string, ValueRange>>;
}

/**
 * A bar chart of reduced categories (ADR-0028, T22 §5.1): one bar per `categories` row, in data
 * order. The panel's fit (`vis/barchart.ts`) sets `names` and may lower `valueLabels`.
 */
export interface BarchartSpec {
  readonly kind: 'barchart';
  readonly title: string;
  readonly unit: Unit;
  readonly orientation: 'horizontal' | 'vertical';
  readonly valueLabels: boolean;
  /** Set by the fit (plan #173 Part 2 §3.4 step 7): no category names are drawn. */
  readonly names?: 'hidden';
  /** Absent = auto: [min(0, drawn, thresholds), max(0, …)], nice-rounded. */
  readonly valueRange?: ValueRange;
  /** Absent = none; at most 8 are drawn, in order (ADR-0022). */
  readonly thresholds?: readonly ThresholdLine[];
  /** A dashed bar at each finite baseline. */
  readonly ghost: boolean;
  /** Nothing is drawn until Epic #9. */
  readonly anomaly: boolean;
  /** Each bar's format by key (#565, ADR-0071); absent, or a key absent, = `unit`, 3 digits. */
  readonly fieldFormat?: FieldFormats;
}

/**
 * A bar gauge (ADR-0047, T22-028 to T22-030): one row (horizontal) or column (vertical) per
 * `categories` row, in data order, every one on the shared `scale`. The panel's fit
 * (`vis/bargauge.ts`) resolves the scale, caps the rows and may hide the names.
 */
export interface BargaugeSpec {
  readonly kind: 'bargauge';
  readonly title: string;
  readonly unit: Unit;
  readonly orientation: 'horizontal' | 'vertical';
  readonly mode: 'basic' | 'gradient' | 'lcd';
  /** The unfilled remainder up to `scale.max` (the headroom), in `surface-2`. */
  readonly track: boolean;
  /** The one scale of every row (T22-028): finite, min < max. */
  readonly scale: ValueRange;
  /**
   * The panel's threshold steps (≤ 8): a 1 px tick each on the track, the gradient's colour stops
   * and the LCD segments' states. Absent = none (series colours).
   */
  readonly thresholds?: readonly ThresholdLine[];
  /** Which side of a step is worse (the panel's thresholds); absent = `above`. */
  readonly direction?: 'above' | 'below';
  /** Thresholds are set and none is in force (T28-003): no mark on `scale` is judged. */
  readonly unjudged?: true;
  /** No names are drawn (the fit, or the layout when no room holds them). */
  readonly names?: 'hidden';
  /** 20 px rows instead of 24 (the board's compact density). */
  readonly density?: 'compact';
  /** Each row's format by key (#565, ADR-0071); absent, or a key absent, = `unit`, 3 digits. */
  readonly fieldFormat?: FieldFormats;
  /** The rows on a scale of their own (#565); absent = every one is on `scale`. */
  readonly tileScale?: TileScales;
}

/** What a gauge and a bullet share (ADR-0057, T22 §4.8): the scale, ranges, steps and baseline. */
interface TileGaugeSpec {
  readonly title: string;
  readonly unit: Unit;
  /** The one scale of every tile (T22 §4.8): finite, min < max. */
  readonly scale: ValueRange;
  /** The threshold bands over the scale, in order (`gaugeBands`); empty without thresholds. */
  readonly ranges: readonly GaugeRange[];
  /** The panel's threshold steps (≤ 8); absent = none. */
  readonly thresholds?: readonly ThresholdLine[];
  /** Which side of a step is worse; absent = `above`. */
  readonly direction?: 'above' | 'below';
  /** Thresholds are set and none is in force (T28-003): no mark on `scale` is judged. */
  readonly unjudged?: true;
  /** The baseline run's offset (T22-012): the ghost tick and the delta; absent = no run. */
  readonly baselineOffset?: '1h' | '1d' | '7d' | '28d';
  /** The baseline run is still out, or failed (#828). */
  readonly comparison?: 'out' | 'failed';
  /** Each tile's format by key (#565, ADR-0071); absent, or a key absent, = `unit`, 3 digits. */
  readonly fieldFormat?: FieldFormats;
  /** The tiles on a scale of their own (#565); absent = every one is on `scale`. */
  readonly tileScale?: TileScales;
}

/**
 * A gauge (ADR-0057, T22-032): one 240° arc per `stats` tile, on the stat's grid; `bands` draws the
 * band ring outside the track.
 */
export interface GaugeSpec extends TileGaugeSpec {
  readonly kind: 'gauge';
  readonly bands: boolean;
}

/**
 * A bullet (ADR-0057, T22-033): one bar per `stats` tile, horizontal (one per row) or vertical (one
 * per column); `target` the 2 px target line (null: none).
 */
export interface BulletSpec extends TileGaugeSpec {
  readonly kind: 'bullet';
  readonly orientation: 'horizontal' | 'vertical';
  readonly target: number | null;
}

/** A geomap's view (ADR-0027): |lat| ≤ 85.0511, lon ∈ [−180, 180), zoom ∈ [0, 14]. */
export interface GeoView {
  readonly lat: number;
  readonly lon: number;
  readonly zoom: number;
}

/** The degrees a geomap view shows (ADR-0027): −180 ≤ west < east ≤ 180; never wraps. */
export interface GeoBounds {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

/**
 * A geomap (ADR-0027, T24 §5.14): markers over the bundled basemap in one Web Mercator world. The
 * engine owns the camera; `view` null fits the shown rows.
 */
export interface GeoMapSpec {
  readonly kind: 'geomap';
  readonly title: string;
  readonly unit: Unit;
  readonly view: GeoView | null;
  readonly motion: 'ease' | 'cut';
  readonly size: { readonly by: 'value' | 'fixed'; readonly min: number; readonly max: number };
  readonly colour: 'group' | 'state';
  readonly symbol: 'circle' | 'square' | 'triangle' | 'diamond';
  readonly labels: 'auto' | 'none';
  readonly cluster: boolean;
  readonly wheelZoom: boolean;
  readonly thresholds?: readonly ThresholdLine[];
}

/** A health state of a state timeline (T21 §5): the state glyphs and colours of T02-004. */
export type HealthState = 'ok' | 'watch' | 'degraded' | 'failing' | 'unknown';

/** A mapping's colour (T21 §5): a health state, or one of the eight series colours. Input only. */
export type MappedColour =
  | { readonly role: 'state'; readonly state: HealthState }
  | { readonly role: 'series'; readonly index: number };

/** A drawn colour: a mapped colour, or the `category-other` token of "other (n)" (never in a spec). */
export type DisplayColour = MappedColour | { readonly role: 'other' };

/** What a value mapping matches (T21-011): a value, a range `from <= v < to`, or no data. */
export type ValueMatch =
  | { readonly kind: 'value'; readonly value: number }
  | { readonly kind: 'range'; readonly from: number; readonly to: number }
  /** Its colour is always `{ role: 'state', state: 'unknown' }` (T21-011). */
  | { readonly kind: 'nan' };

/** One value mapping (T21-011): at most 32, text 1 to 64 characters, plain text; first match wins. */
export interface ValueMapping {
  readonly match: ValueMatch;
  readonly text: string;
  readonly colour: MappedColour;
}

/**
 * A state timeline (T21 §5, ADR-0041): one row per series, time across, each value drawn as its
 * mapped state or category. `page` is the frame's paging (the panel footer), not a board key.
 */
export interface StateTimelineSpec {
  readonly kind: 'stateTimeline';
  readonly title: string;
  readonly unit: Unit;
  readonly mappings: readonly ValueMapping[];
  readonly showValues: 'auto' | 'always' | 'never';
  /** The share of a row's pitch the bar fills, 0.5 to 1. */
  readonly rowHeight: number;
  /** Rows per page, 1 to 100; a row is never shorter than 16 CSS px. */
  readonly perPage: number;
  /** The page shown, from 0; absent = 0 (clamped to the last page). */
  readonly page?: number;
  /** A panel's alerts (#856): the band under the plot alone; no tint, areas or problem. */
  readonly alerts?: AlertPaint;
}

/** One part of a state row (T21-004): a sample's cover or uncovered time, its mapping resolved. */
export interface PartFacts {
  readonly fromMs: number;
  readonly toMs: number;
  /** Null = no data (uncovered time or a non-finite sample). */
  readonly value: number | null;
  /** The drawn text: `text`, or "other (n)" for a member of "other (n)". */
  readonly displayText: string;
  readonly displayColour: DisplayColour;
  /** A member of "other (n)" (T21-003). */
  readonly inOther: boolean;
  /** The first matching mapping's index, or null. */
  readonly mapping: number | null;
  /** The original text (its mapping's, or the value in the unit). */
  readonly text: string;
  /** The health state; null for a category. */
  readonly state: HealthState | null;
}

/** A member of a reduction mark (T25-011 `MemberFacts`). */
export interface RunMember {
  readonly fromMs: number;
  readonly toMs: number;
  readonly text: string;
  readonly state: HealthState | null;
}

/** A run of equal display parts, or a reduction mark of short runs (T21-004, T21-005). */
export interface RunFacts {
  readonly fromMs: number;
  readonly toMs: number;
  /** The display text ("n states" for a reduction). */
  readonly text: string;
  readonly state: HealthState | null;
  readonly mixed: boolean;
  /** Finite raw values, ascending, at most 8. */
  readonly distinct: readonly number[];
  /** The first 8 distinct original texts, in order. */
  readonly texts: readonly string[];
  /** Every distinct text. */
  readonly textCount: number;
  /** `${panelId}:${seriesKey}:${fromMs}`, or `…:r${fromMs}` for a reduction: unique per panel. */
  readonly runId: string;
  /** A reduction's first 8 member runs; [] for a run. */
  readonly members: readonly RunMember[];
  /** 0 for a run. */
  readonly memberCount: number;
  readonly samples: number;
}

/** The complete member lists of a run or reduction (T25-011 `MemberList`), for "+k more". */
export interface RunMemberList {
  readonly texts: readonly string[];
  readonly members: readonly RunMember[];
}

/** A value range of a histogram (T21-015, ADR-0045): raw bin edges, `from < to`. */
export interface XRange {
  readonly from: number;
  readonly to: number;
}

/**
 * A histogram over raw values (T21 §5, ADR-0045): bars over value bins, stacked or overlaid by
 * group, with an optional CDF or ECDF on a 0–100 % right axis. It has no time axis. `ghost` and
 * `anomaly` are accepted and draw nothing (T21-015). `xRange` is the value brush's band (T21-015
 * `setXRange`, carried in the spec so the seam gains no method); absent or null = none.
 */
export interface HistogramSpec {
  readonly kind: 'histogram';
  readonly title: string;
  readonly unit: Unit;
  readonly ghost?: boolean;
  readonly anomaly?: boolean;
  readonly scale: 'linear' | 'log';
  readonly groupMode: 'stack' | 'overlay';
  readonly cumulative: 'none' | 'cdf' | 'ecdf';
  readonly xRange?: XRange | null;
}

/** How the 3D lane labels lie (owner decision 2026-11-30): along the lanes or facing the viewer. */
export type LaneLabels = 'along' | 'facing';

/** T27-016: which rows the crosshair tooltip's card shows. */
export type TooltipMode = 'single' | 'all' | 'hidden';
/** T27-016: the order of the card's rows, the keyboard's rows and the value text. */
export type TooltipSort = 'none' | 'asc' | 'desc';
/** T27-016: a line's tooltip, resolved (`vis/tooltip.ts`). */
export interface TooltipSpec {
  readonly mode: TooltipMode;
  readonly sort: TooltipSort;
  /** Each line's own line of another time, by key and both ways: `single` has its value too. Absent = none. */
  readonly pairs?: Readonly<Record<string, string>>;
  /** The lines are ranges of so many series (T07-044), which the card says beside the time. Absent = none. */
  readonly of?: string;
}

/**
 * What a line's renderer draws of a board panel's linked alert rules (#526 part B §3.1, T27-013):
 * the rest (lines, chips, lanes, marks) is a DOM layer over the plot.
 */
export interface AlertPaint {
  /**
   * Firing intervals, disjoint, in time order, uncapped (rasterised per pixel column); `toMs` null =
   * the plot's right edge.
   */
  readonly tint: readonly {
    readonly fromMs: number;
    readonly toMs: number | null;
    readonly state: ThresholdState;
  }[];
  /** Range rules' areas on the left axis, at most 16; null = the plot's edge. */
  readonly areas: readonly {
    readonly lo: number | null;
    readonly hi: number | null;
    readonly state: ThresholdState;
  }[];
  /** Lanes to reserve under the plot, 0–4. */
  readonly laneRows: number;
  /** Problem series keys (T27-009 (c)), stroked again after every other series. */
  readonly problem: readonly string[];
}

/** Validated data, never code. One axis per side; the time axis is the Context window. */
export type VisSpec =
  | {
      readonly kind: 'line';
      readonly title: string;
      readonly unit: Unit;
      /** The user's value-axis pin (#93); absent = auto. */
      readonly valueRange?: ValueRange;
      /**
       * Each series' format by key (ADR-0071, #421); absent, or a key absent, = `unit` at three
       * significant digits.
       */
      readonly fieldFormat?: FieldFormats;
      /** Absent = none; at most 8 are drawn, in order (ADR-0022). */
      readonly thresholds?: readonly ThresholdLine[];
      /** A gradient area under 1–4 series (ADR-0036); absent or false = none. */
      readonly area?: boolean;
      /** Every series' style (T27 §5, ADR-0043); absent = `{ fill: 'auto', stack: null }`. */
      readonly style?: LineStyle;
      /** T27 §5 (#69 Part 1: drawn by the engine; Canvas 2D draws today's picture): */
      readonly thresholdDisplay?: 'lines' | 'areas' | 'linesAndAreas' | 'off';
      /** Which side of each step its area fills, and which way the `scheme` fill's steps are worse; absent = `above`. */
      readonly thresholdDirection?: 'above' | 'below';
      /** Time regions, resolved to absolute ms by the app. */
      readonly regions?: readonly RegionBand[];
      /**
       * The Y axes, at most one per side; absent = a linear left axis. A `right` one takes the
       * series whose `seriesStyle` names it, each group drawn on its own axis's scale.
       */
      readonly axes?: readonly AxisSpec[];
      /** Per series key (16 lower-case hex digits), its axis and its own style. */
      readonly seriesStyle?: Readonly<Record<string, SeriesStyle>>;
      /** The 3D lines' halo (owner decision 2026-11-30); absent = on. False under forced colours. */
      readonly glow?: boolean;
      /**
       * The 3D lane labels' names by series key (the legend's display names); absent = label sets.
       */
      readonly laneNames?: Readonly<Record<string, string>>;
      /** How the 3D lane labels lie (the workspace's "Labels" option); absent = `along`. */
      readonly laneLabels?: LaneLabels;
      /** T30-001 (ADR-0056): what colours the strokes and fills per view; absent = series in both. */
      readonly colourBy?: ColourBy;
      /** T30-002: the value ramp's [lo, hi], raw values (the axis scales them); absent = the data's. */
      readonly colourDomain?: { readonly lo: number; readonly hi: number };
      /** T30-006: forced colours: each threshold band of the strokes in its pattern. */
      readonly bandPatterns?: boolean;
      /**
       * T27-016: the crosshair tooltip's mode and row order; absent = `{ mode: 'all', sort: 'desc' }`.
       * Host only: `ChartFrame` never sends it to a renderer.
       */
      readonly tooltip?: TooltipSpec; /**
       * A board panel's linked alert rules as the renderer draws them (#526 part B, T27-013 (b),
       * (c), T27-009 (c)): the firing tint and range areas behind the series, the lane band under
       * the plot and the problem series stroked last. 2D only; absent = today's picture.
       */
      readonly alerts?: AlertPaint;
    }
  | {
      readonly kind: 'bars';
      readonly title: string;
      readonly unit: Unit;
      /** More modes later; one value now. */
      readonly stacking: 'normal';
      /** The label naming the category, e.g. `level`. */
      readonly categoryLabel: string;
      /** Bottom-to-top stack order only; colour is per series. */
      readonly categoryOrder: readonly string[];
      /** 0..7 by key: the series that took another colour than their usual one (ADR-0095); absent = none. */
      readonly colours?: Readonly<Record<string, number>>;
      /** The values are counts of log lines: merged steps add up. Absent: the highest stays (#849). */
      readonly counts?: true;
      /**
       * The query's step: the data's times are the steps' starts, each value is of the step to the next.
       * A count's time is shown as that start, any other value's as its own, the step's end (#849).
       */
      readonly stepMs?: number;
      /** The user's value-axis pin (#93); absent = auto. */
      readonly valueRange?: ValueRange;
      /** Absent = none; at most 8 are drawn, in order, on the stacked value axis (ADR-0022). */
      readonly thresholds?: readonly ThresholdLine[];
      /** A board panel's alerts (#646): the tint and the lanes, as a line's, on the same time axis. */
      readonly alerts?: AlertPaint;
      /** As a line's, host only. */
      readonly tooltip?: TooltipSpec;
    }
  | {
      readonly kind: 'heatmap';
      readonly title: string;
      readonly unit: Unit;
      readonly countUnit: Unit;
      /** A panel's alerts (#856): the tint behind the cells and the band under the plot; no areas, no problem. */
      readonly alerts?: AlertPaint;
      /** As a line's, host only. */
      readonly tooltip?: TooltipSpec;
    }
  /**
   * With series data, a sparkline of the first series is drawn under the value (ADR-0022); with
   * `stats` data, one tile per stat tile in a grid (ADR-0051).
   */
  | StatSpec
  | BarchartSpec
  | PieSpec
  | BargaugeSpec
  | GaugeSpec
  | BulletSpec
  | GeoMapSpec
  | StateTimelineSpec
  | HistogramSpec;

export interface FrameInit {
  /** IANA zone for the time axis. */
  readonly timeZone: string;
  /** Keydown source for the crosshair; null for stat. */
  readonly keyTarget: HTMLElement | null;
  /** Diagnostic identity of the frame: tags its `chart-draw` measures (#90, ADR-0019). */
  readonly id?: string;
  /** The board panel (T21 §5 `panelId`): state timeline run ids are unique per panel; absent = `id`. */
  readonly panelId?: string;
}

/** CSS px, relative to the canvas. */
export interface PlotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HoverRow {
  readonly key: string;
  readonly name: string;
  /** 0..7 → series-1..8; null for heatmap rows. */
  readonly colourIndex: number | null;
  /**
   * The series' own value (a stacked series' raw value, T27-004); NaN where the line draws a
   * missing value as 0 (`nulls` `zero`, T27-002): the tooltip reads "no value".
   */
  readonly value: number;
  /** Where the value is drawn when that differs: a stacked series' top (T27-004); absent = value. */
  readonly drawn?: number;
}

/** The hover of a time chart: the crosshair's time and the rows under it. */
export interface TimeHoverEvent {
  readonly source: 'pointer' | 'keyboard';
  /** The snapped sample or bucket start. */
  readonly tMs: number;
  /** A heatmap's column: its end, and how many steps its cells are the highest of when more than one (#857). */
  readonly toMs?: number;
  readonly steps?: number;
  readonly xCss: number;
  readonly yCss: number;
  /** Every shown series, in draw order; NaN samples omitted. */
  readonly rows: readonly HoverRow[];
  /**
   * The hovered series' key (its row and line emphasised): in 3D the lane under the pointer (owner
   * decision 2026-11-30), in 2D the line nearest the pointer within 8 CSS px (#535); absent for
   * the keyboard and away from every line.
   */
  readonly lane?: string;
  /**
   * T27-016 (#583): of the rows with a finite drawn value, the key of the one drawn nearest the
   * pointer's y and within 40 CSS px of it, each on its own axis; ties to the earlier row. Of bars, the
   * segment under the pointer, else the nearest one; of a heatmap, its bucket. 2D pointer hovers only.
   */
  readonly nearest?: string;
  /** The y of the `lane`'s row, else the `nearest`'s, CSS px: where its dot is (T27-016). 2D line pointer hovers only. */
  readonly pointY?: number;
}

/** The hover of a geomap (ADR-0027): no time and no rows; `item` is the mark. */
export interface GeoHoverEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly tMs: null;
  readonly xCss: number;
  readonly yCss: number;
  readonly rows: readonly [];
  readonly item: Extract<HoverItem, { kind: 'geo' }>;
}

/**
 * The hover of a state timeline (T21 §4.2): the instant under the pointer or the focused mark's
 * start, no rows, and the segment there.
 */
export interface StateHoverEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly tMs: number;
  readonly xCss: number;
  readonly yCss: number;
  readonly rows: readonly [];
  readonly item: Extract<HoverItem, { kind: 'segment' }>;
}

/**
 * The hover of a histogram (T21-015, ADR-0045): no time (other panels draw no cursor), no rows;
 * `item` is the bin segment under the pointer or the keyboard focus, and (`xCss`, `yCss`) its top
 * centre.
 */
export interface BinHoverEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly tMs: null;
  readonly xCss: number;
  readonly yCss: number;
  readonly rows: readonly [];
  readonly item: Extract<HoverItem, { kind: 'bin' }>;
}

/**
 * Consumers of `tMs` narrow on `tMs !== null`; only a geomap emits a `GeoHoverEvent`, only a
 * histogram a `BinHoverEvent`.
 */
export type HoverEvent = TimeHoverEvent | GeoHoverEvent | StateHoverEvent | BinHoverEvent;

export interface BrushEvent {
  readonly fromMs: number;
  readonly toMs: number;
  readonly gesture: 'drag' | 'zoomOut';
}

/** A committed camera move (T03 §4.4): the gesture ended and changed the view. */
export interface CommitEvent {
  /** The new absolute window, whole ms, `fromMs < toMs`; null when the gesture did not move time. */
  readonly window: TimeWindow | null;
  /** A new manual value range; `'auto'` clears the pin; null when the gesture did not move values. */
  readonly value: ValueRange | 'auto' | null;
  readonly gesture: 'wheel' | 'pan' | 'axis' | 'fit';
}

/**
 * The page selection a frame draws (ADR-0025, T25-006): series or stream keys and an optional
 * interval [fromMs, toMs). Empty keys and a null interval leave every mark as it was.
 */
export interface FrameSelection {
  readonly keys: readonly string[];
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

/** The mark under a click or the keyboard crosshair (ADR-0025; T21 adds `segment`). */
export type HoverItem =
  | { readonly kind: 'point'; readonly key: string; readonly tMs: number; readonly value: number }
  | {
      readonly kind: 'bucket';
      /** The bound index. */
      readonly index: number;
      readonly tMs: number;
      readonly toMs: number;
      readonly count: number;
      /** The steps it is the highest of; absent: one. */
      readonly steps?: number;
    }
  /** A geomap mark (ADR-0027): a row key or `cluster:` + seed, and its row keys, sorted. */
  | { readonly kind: 'geo'; readonly id: string; readonly keys: readonly string[] }
  /**
   * A state timeline segment (T21-005): the part covering `atMs`, its run, and what is drawn there
   * (`displayed`: the run, or the reduction mark when `reason` is `reduced`). `lists` holds the
   * complete member lists of `displayed`, which the panel's `resolveMembers` returns (T25-011).
   */
  | {
      readonly kind: 'segment';
      readonly key: string;
      readonly atMs: number;
      readonly part: PartFacts;
      readonly run: RunFacts;
      readonly displayed: RunFacts;
      readonly reason: 'covers' | 'reduced';
      readonly lists: RunMemberList;
      /** The parts `displayed` holds ("reduced: n parts", T21-009). */
      readonly parts: number;
    }
  /**
   * A histogram bin segment (T21 §5, T21-015): bin `index` of drawn group `group`, its raw edges,
   * count, share of the panel's drawable values, share of its group's, and the cumulative share
   * at `to` (null when the panel shows no cumulative curve).
   */
  | {
      readonly kind: 'bin';
      readonly index: number;
      readonly group: number;
      readonly from: number;
      readonly to: number;
      readonly count: number;
      readonly share: number;
      readonly groupShare: number;
      readonly cumulative: number | null;
    }
  /**
   * A histogram's value brush (T21 §5 `XRangeEvent`, ADR-0045): whole bins `first` to `last`,
   * from = their first raw edge and to = their last (`from < to`). It comes as a `select` item.
   */
  | {
      readonly kind: 'xRange';
      readonly first: number;
      readonly last: number;
      readonly from: number;
      readonly to: number;
    };

/** A histogram's value brush (T21 §5): the `select` event whose item is an `xRange`. */
export interface XRangeEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly item: Extract<HoverItem, { kind: 'xRange' }>;
}

/** A click on the plot (ADR-0025): the mark under it, or null for an empty click. */
export interface SelectEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly item: HoverItem | null;
}

/** A threshold label as laid out (ADR-0022), CSS px relative to the canvas. */
export interface ThresholdLabelBox {
  readonly box: PlotRect;
  /** The full text: `${glyph} ${label}`, or for an overflow chip every hidden label, joined by '; '. */
  readonly text: string;
  /** Truncated with an ellipsis, or an overflow chip (`+N`): the DOM shows `text` on hover/focus. */
  readonly clipped: boolean;
}

export type EventKind = 'deploy' | 'config' | 'flag' | 'annotation';

/** A deploy or event marker on the time axis (ADR-0023): a vertical line with a label above the plot. */
export interface EventMarker {
  readonly id: string;
  /** ms since the epoch; a non-finite value is not drawn. */
  readonly atMs: number;
  /** The end of a ranged event, ms; null for a point. Tooltip only. */
  readonly endMs: number | null;
  readonly kind: EventKind;
  /** Plain text, never markup (T02-019). */
  readonly title: string;
}

/** An event label as laid out (ADR-0023), CSS px relative to the canvas. */
export interface EventLabelBox {
  readonly box: PlotRect;
  /** CSS px of the first member's line. */
  readonly x: number;
  /** The members, in (atMs, id) order. */
  readonly ids: readonly string[];
  /** The full label of each member, joined by '; '. */
  readonly text: string;
  /** Truncated, or a `+N` chip: the DOM shows `text` on hover and focus. */
  readonly clipped: boolean;
}

export interface FrameSummary {
  readonly kind: VisKind;
  /** The geomap's camera and marks (ADR-0027); null for the other kinds. */
  readonly geo: {
    readonly view: GeoView;
    readonly bounds: GeoBounds;
    readonly level: number;
    readonly marks: number;
    readonly clusters: number;
  } | null;
  /** Heatmap: buckets; bars: categories; stat: 1; barchart: `coverage.total`. */
  readonly seriesTotal: number;
  readonly seriesShown: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly last: number | null;
  readonly plot: PlotRect;
  /** The drawn value axis (line, bars); null for heatmap and stat. */
  readonly valueAxis: {
    readonly min: number;
    readonly max: number;
    readonly manual: boolean;
  } | null;
  /**
   * The values a line's axes do not show (T27-006, #408), in the window: `nonPositive` on a log axis
   * ("N ≤ 0 not shown"), `outside` a fixed range ("K values outside the fixed range"). Absent =
   * none of either.
   */
  readonly excluded?: { readonly nonPositive: number; readonly outside: number };
  /** The threshold labels in stack order (line, bars; [] otherwise; ADR-0022). */
  readonly thresholdLabels: readonly ThresholdLabelBox[];
  /** The event labels in x order (line, bars, heatmap; [] for stat; ADR-0023). */
  readonly eventLabels: readonly EventLabelBox[];
  /** The frame data's coverage, copied (categories only; ADR-0028). */
  readonly coverage?: Coverage;
  /**
   * Bars over time with steps under 2 CSS px (#849): each bar is of `steps` steps, their sum (a spec
   * with `counts`) or the one with the highest total. Absent: each bar is one step.
   */
  readonly binned?: { readonly steps: number; readonly by: 'sum' | 'highest' };
  /**
   * Barchart: how far each bar and its value reach to the axis's high end, in draw order: an x of bars that
   * lie (`along`), else a y; and how much of its row or column the thicker of the two takes, around its middle.
   */
  readonly bars?: {
    readonly along: boolean;
    readonly ends: readonly number[];
    readonly across: readonly number[];
  };
  /** Barchart: no category names were drawn (T22-004). */
  readonly namesHidden?: true;
  /** Barchart: no value labels were drawn (the spec's `valueLabels` is false). */
  readonly valuesHidden?: true;
  /**
   * Heatmap and state timeline with `alerts` (#856): the band left under the plot for their marks and lanes,
   * CSS px; 0: the cells need the room. Absent otherwise.
   */
  readonly alertBand?: number;
  /** State timeline: what the frame drew (T21-005, T21-008); absent on the other kinds. */
  readonly states?: StateSummary;
  /** Histogram: what the frame drew (ADR-0045); absent on the other kinds. */
  readonly histogram?: HistogramSummary;
  /** State timeline and histogram: the summary facts (T21-010, T21-015); absent on the other kinds. */
  readonly facts?: SummaryFacts;
}

/** A histogram's drawn bins (ADR-0045): `valueAxis` is its count axis. */
export interface HistogramSummary {
  /** Bins (k) and drawn groups. */
  readonly bins: number;
  readonly groups: number;
  /** The edge labels drawn on the value axis, in edge order (`binLabels`, thinned to fit). */
  readonly labels: readonly string[];
  /** The right 0–100 % axis is drawn (a CDF or ECDF). */
  readonly cumulative: boolean;
  /** The value brush band, as drawn; null = none. */
  readonly xRange: XRange | null;
  /** A selection dims the bars (`selectedCounts` matched); false = nothing dims. */
  readonly dimmed: boolean;
  /** Bins of an isolated tail, cued above their bars (ADR-0045), ascending. */
  readonly outliers: readonly number[];
}

/** A state timeline's drawn rows and reductions (T21-005, T21-008, §4.4). */
export interface StateSummary {
  /** Rows received (the "showing 500 of N" N, before the cap). */
  readonly total: number;
  /** Rows after the 500-row cap. */
  readonly capped: number;
  readonly page: number;
  readonly pages: number;
  /** Rows on this page. */
  readonly rows: number;
  /** Reduction marks drawn (k) and the parts they hold (n). */
  readonly reduced: number;
  readonly reducedParts: number;
  /** Some alert run is drawn wider than it lasted (T21-003, #857). */
  readonly widened?: true;
  /** Series no longer returned (T21-008 (b)). */
  readonly vanished: number;
  /** Per page: the worst watch, degraded or failing state of its rows, else null. */
  readonly pageWorst: readonly (HealthState | null)[];
}

/**
 * The facts a panel's summary states (T21 §5): `extent` is null for kinds without one; the
 * histogram fills it with the drawable minimum and maximum (T21-015).
 */
export interface SummaryFacts {
  readonly subject: string;
  readonly current: { readonly text: string; readonly series: string } | null;
  readonly change: {
    readonly series: string;
    readonly from: string;
    readonly to: string;
    readonly atMs: number;
  } | null;
  readonly extent: { readonly min: number; readonly max: number } | null;
  /** Null until baselines (ADR-0012). */
  readonly baselineRatio: number | null;
}

/**
 * The bar under the pointer or the keyboard focus (ADR-0028): its key, its draw index, the value end
 * and band centre of the bar (CSS px), and one row (`colourIndex` null when state-coloured).
 */
export interface MarkEvent {
  readonly source: 'pointer' | 'keyboard';
  readonly key: string;
  /** Draw order. */
  readonly index: number;
  readonly xCss: number;
  readonly yCss: number;
  readonly rows: readonly HoverRow[];
}

/** A click on a bar (`keys` = [its key]) or on no bar (`[]`), or a brush (Part 3; ADR-0028). */
export interface PickEvent {
  readonly keys: readonly string[];
  readonly gesture: 'click' | 'brush';
  readonly source: 'pointer' | 'keyboard';
}

/** The visible canvas was drawn completely at this size (#90, ADR-0019). */
export interface DrawnEvent {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  /**
   * A frame of a refresh follow's motion (ADR-0054): the window and value axis it shows. The frame
   * holds its `a11y` summary while the motion runs and reports the landed one when it ends.
   */
  readonly glide?: GlideView;
}

/** What a frame of a refresh follow's motion shows (ADR-0054). */
export interface GlideView {
  readonly fromMs: number;
  readonly toMs: number;
  readonly valueAxis: FrameSummary['valueAxis'];
}

/** A geomap camera gesture that moved the view (ADR-0027): the new view and bounds. */
export interface GeoCommitEvent {
  readonly view: GeoView;
  readonly bounds: GeoBounds;
  readonly gesture: 'wheel' | 'pan' | 'box' | 'keys' | 'fit' | 'dblclick';
}

/** An Alt+drag over a geomap (ADR-0027): the covered row keys. */
export interface GeoBrushEvent {
  readonly keys: readonly string[];
}

/**
 * A geomap's marks in keyboard order with their in-view flags (ADR-0027): on the first draw, after
 * each commit, on new data and on a cluster level change.
 */
export interface GeoMarksEvent {
  readonly level: number;
  readonly marks: readonly {
    readonly id: string;
    readonly kind: 'marker' | 'cluster';
    readonly keys: readonly string[];
    readonly inView: boolean;
  }[];
}

/** One camera key of a geomap (ADR-0027 §5). */
export type CameraKey = 'in' | 'out' | 'fit' | 'panLeft' | 'panRight' | 'panUp' | 'panDown';

export interface FrameEvents {
  hover: HoverEvent | null;
  brush: BrushEvent;
  select: SelectEvent;
  a11y: FrameSummary;
  drawn: DrawnEvent;
  commit: CommitEvent;
  mark: MarkEvent | null;
  pick: PickEvent;
  geoCommit: GeoCommitEvent;
  geoBrush: GeoBrushEvent;
  geoMarks: GeoMarksEvent;
  /** A plain wheel over a time chart's plot, left to the page: the frame shows the zoom hint. */
  wheelHint: null;
  /**
   * A pan in the 3D Waterfall look, whose camera is fixed (owner decision 2026-12-01): the frame
   * shows "View is fixed in Waterfall" for 1 s.
   */
  viewFixedHint: null;
  /** The frame's 3D view (ADR-0044): on bind, and as the morph and the view change. */
  view3d: View3dState;
}

export interface ChartEngine {
  createFrame(canvas: HTMLCanvasElement, init: FrameInit): ChartFrame;
  /** What draws scenes of boxes (ADR-0100), or why nothing here can (a category). */
  boxes?(): Promise<BoxEngine | string>;
}

export interface ChartFrame {
  setSpec(spec: VisSpec): void;
  setData(data: FrameData): void;
  /**
   * A no-op on a geomap frame (ADR-0027). `morph` (the range morph): a line chart's camera tweens
   * from the range on screen to `w`, and the data that arrives for it next is revealed by a sweep;
   * absent or `cut`: an instant cut (reduced motion, the first window).
   */
  setTimeWindow(w: TimeWindow, motion?: TimeMotion): void;
  setTheme(t: ThemeName): void;
  /** Replaces the event markers; [] = none (ADR-0023); a no-op on a geomap frame (ADR-0027). */
  setEvents(events: readonly EventMarker[]): void;
  /** The page selection drawn in the next frame; null = none; an equal value is ignored (ADR-0025). */
  setSelection(sel: FrameSelection | null): void;
  resize(cssWidth: number, cssHeight: number, dpr: number): void;
  /**
   * A geomap's focus ring and zoom anchor (ADR-0027); a bar gauge's keyboard focus row, scrolled
   * into view (ADR-0047); null = none; a no-op on other kinds.
   */
  setFocusMark(id: string | null): void;
  /** One camera key of a geomap, about the focus mark if it is in view; a no-op elsewhere. */
  cameraKey(k: CameraKey): void;
  /**
   * The 3D view (ADR-0044, T27-012): `morph` over `motion.morph-3d`, `cut` at once (reduced
   * motion cuts either way). A no-op where `view3d.available` is false.
   */
  setView(view: '2d' | '3d', motion: 'morph' | 'cut'): void;
  /** The 3D look (owner decision 2026-11-30); absent or a no-op without 3D. */
  setView3dStyle?(style: 'waterfall' | 'perspective'): void;
  /**
   * Stops drawing at once: no more frames, input or view records until `dispose` (the 3D
   * workspace's Close, owner decision 2026-12-01). Absent: a frame that draws only when told.
   */
  freeze?(): void;
  /**
   * The host's emphasised series (#535): a legend row under the pointer or the keyboard
   * crosshair's row, by key; null = none. A line chart draws it as it draws its own pointer
   * hover's (which wins over it): in 2D the series wider over the others dimmed, unless a
   * selection dims (the selection wins); in 3D its lane's emphasis. Absent or a no-op elsewhere.
   */
  setEmphasis?(key: string | null): void;
  /**
   * T27-016: only the series the tooltip is about has a dot on a line chart's crosshair (`single`), not every row.
   * Absent or a no-op elsewhere.
   */
  setOneDot?(one: boolean): void;
  on<E extends keyof FrameEvents>(e: E, cb: (ev: FrameEvents[E]) => void): () => void;
  dispose(): void;
}

// #611: the failure-reason allowlist, for the adapter too (it imports only this seam, T03-001).
export { engineReason, type EngineReason } from './reason';
// ADR-0100: the seam's boxes, for the adapter too.
export {
  BOX_FOV,
  boxWire,
  type BoxEngineFrame,
  type BoxesSpec,
  type BoxEvents,
  type BoxFrame,
  type BoxPlaces,
  type BoxPose,
} from './boxes';
import type { BoxEngine } from './boxes';
