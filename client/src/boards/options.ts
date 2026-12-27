/**
 * Panel options (board spec v3; T22 §6.1, plan #173 Part 1 §3.3 and §3.6; the widget keys by board
 * spec v5, plan #198 Part 1, T24 §5.1; the board list keys by v6, plan #216 Part 1, T24 §5.5; the
 * geomap keys by v7, plan #234 Part 1 §3.3, T24 §5.15; the log display keys by v12, #298; the stat's queryType by v14, #292;
 * a Logs panel's minimap and prettify by v16, the log-view version, #370; its dedupe by v17, the
 * log-dedupe version, #372; the state timeline's keys by v18, #170, T21 §5; the table version's keys by v19, #414; a line's fill and stacking by v20, #405,
 * T27 §6; the histogram's keys by v21, #208, T21 §5; a line's draw style by v22, #406, T27 §6;
 * a line's interpolation and missing data by v23, #407, T27 §6; the gauge and bullet keys by v26,
 * the gauge version, #430; a line's colourBy by v27, #484, T30 §6; the bar chart's, pie's, bar
 * gauge's and histogram's queryType by v29, the instant-kinds version, #551, T22-020; the bar
 * chart's groupBy and groupMode by v30, the grouped-bars version, #434, T22 §4.9.2; a line's
 * tooltip by v32, the tooltip version, #583, T27-016; a Logs panel's view mode and patternBaseline
 * by v33, the log-patterns version, #376, T26 §5.3): the
 * keys each kind allows, their types, members and values, the kinds not drawn yet, a kind change
 * (valid values only, #173 Part 3a), and the bar chart's defaults. The Go tables
 * (`server/internal/spec/shape.go`, `validate.go`) are the same; both
 * suites compare them with `api/fixtures/board-spec/option-keys.json`.
 */
import type {
  DataPanelSpec,
  DataVisKind,
  LineStyleOptions,
  PanelVisKind,
  VisOptions,
} from '../api/types';
import type { Reducer } from '../data/frames';
import type { GeomapOptions } from '../vis/geo/frame';
import type { LocationOption } from '../vis/geo/locate';
import type { GroupMode } from '../vis/barGroups';
// A cycle with `spec.ts`, safe: neither module reads the other's bindings while it loads.
import { optionValueValid, validTarget } from './spec';
import { keepAxes } from './axes';
import { keepFields } from './fields';

/** The axes a kind keeps (board spec v24, `boards/axes.ts`). */
export { keepAxes };

export type OptionKey = keyof VisOptions;
export type Sort = 'valueDesc' | 'valueAsc' | 'label' | 'none';

/** Every option key, in the order the rules pass checks them (§3.3 row order). */
export const OPTION_ORDER: readonly OptionKey[] = Object.freeze([
  'reducer',
  'baselineOffset',
  'categoryBy',
  'sort',
  'orientation',
  'valueLabels',
  'min',
  'max',
  'donut',
  'labels',
  'parts',
  'layout',
  'colourMode',
  'textMode',
  'graphMode',
  'mode',
  'content',
  'language',
  'zones',
  'hourCycle',
  'seconds',
  'date',
  'countdown',
  'query',
  'tag',
  'limit',
  'location',
  'size',
  'colour',
  'groupBy',
  'symbol',
  'cluster',
  'wheelZoom',
  'view',
  'wrap',
  'order',
  'rowLabels',
  'level',
  'queryType',
  'minimap',
  'prettify',
  'dedupe',
  'patternBaseline',
  'mappings',
  'showValues',
  'rowHeight',
  'perPage',
  // The table version (#414, T22 §4.7.8).
  'rows',
  'reducers',
  'joinBy',
  'columns',
  'filters',
  'footerScope',
  'frozen',
  'track',
  'fillOpacity',
  'gradientMode',
  'stack',
  'stackGroup',
  'binMode',
  'binCount',
  'binWidth',
  'scale',
  'groupMode',
  'cumulative',
  'drawStyle',
  'lineWidth',
  'lineStyle',
  'dash',
  'showPoints',
  'pointSize',
  'transform',
  'barWidth',
  'barAlignment',
  'lineInterpolation',
  'nulls',
  'connectBelowMs',
  'gapAboveMs',
  // The gauge version (#430, T22 §4.8.2).
  'target',
  'bands',
  // The colour-by version (#484, T30 §6).
  'colourBy',
  // The tooltip version (#583, T27-016).
  'tooltip',
  // The pie-style version (T22 §6.5.3).
  'pieStyle',
] as const);

/** The JSON type of each key (the shape pass). */
export const OPTION_TYPES: Readonly<
  Record<OptionKey, 'string' | 'bool' | 'number' | 'array' | 'object'>
> = Object.freeze({
  reducer: 'string',
  baselineOffset: 'string',
  categoryBy: 'string',
  sort: 'string',
  orientation: 'string',
  valueLabels: 'bool',
  min: 'number',
  max: 'number',
  donut: 'bool',
  labels: 'string',
  parts: 'bool',
  layout: 'string',
  colourMode: 'string',
  textMode: 'string',
  graphMode: 'string',
  mode: 'string',
  content: 'string',
  language: 'string',
  zones: 'array',
  hourCycle: 'string',
  seconds: 'bool',
  date: 'bool',
  countdown: 'object',
  query: 'string',
  tag: 'string',
  limit: 'number',
  location: 'object',
  size: 'object',
  colour: 'string',
  groupBy: 'string',
  symbol: 'string',
  cluster: 'bool',
  wheelZoom: 'bool',
  view: 'object',
  wrap: 'bool',
  order: 'string',
  rowLabels: 'array',
  level: 'string',
  queryType: 'string',
  minimap: 'bool',
  prettify: 'bool',
  dedupe: 'string',
  patternBaseline: 'string',
  mappings: 'array',
  showValues: 'string',
  rowHeight: 'number',
  perPage: 'number',
  rows: 'string',
  reducers: 'array',
  joinBy: 'array',
  columns: 'array',
  filters: 'array',
  footerScope: 'string',
  frozen: 'number',
  track: 'bool',
  fillOpacity: 'number',
  gradientMode: 'string',
  stack: 'string',
  stackGroup: 'string',
  binMode: 'string',
  binCount: 'number',
  binWidth: 'number',
  scale: 'string',
  groupMode: 'string',
  cumulative: 'string',
  drawStyle: 'string',
  lineWidth: 'number',
  lineStyle: 'string',
  dash: 'array',
  showPoints: 'string',
  pointSize: 'number',
  transform: 'string',
  barWidth: 'number',
  barAlignment: 'string',
  lineInterpolation: 'string',
  nulls: 'string',
  connectBelowMs: 'number',
  gapAboveMs: 'number',
  target: 'number',
  bands: 'bool',
  colourBy: 'string',
  tooltip: 'object',
  pieStyle: 'string',
});

/**
 * The members of the object keys (zones' items, countdown), in order: each a required string (the
 * Go `zoneShape`, `countdownShape`).
 */
export const OPTION_MEMBERS = Object.freeze({
  zones: ['tz', 'label'],
  countdown: ['to', 'label', 'after'],
} as const satisfies Partial<Record<OptionKey, readonly string[]>>);

/** The keys whose value may be JSON null, the same stored value as absent (board spec v7). */
export const OPTION_NULLABLE: readonly OptionKey[] = Object.freeze(['groupBy', 'view'] as const);

/**
 * The object keys (board spec v7's geomap keys, the Go `locationShape`, `sizeShape`, `viewShape`;
 * the table's; v32's tooltip, `tooltipShape`): each member's JSON type and whether it is required.
 */
export const OPTION_OBJECT_MEMBERS = Object.freeze({
  location: {
    mode: ['string', 'required'],
    lat: ['string', 'optional'],
    lon: ['string', 'optional'],
    field: ['string', 'optional'],
    gazetteer: ['string', 'optional'],
    country: ['string', 'optional'],
  },
  size: { by: ['string', 'optional'], min: ['number', 'optional'], max: ['number', 'optional'] },
  view: { lat: ['number', 'required'], lon: ['number', 'required'], zoom: ['number', 'required'] },
  // The table version (#414): a column entry and a filter, the items of `columns` and `filters`.
  columns: {
    field: ['string', 'required'],
    width: ['number', 'optional'],
    hidden: ['bool', 'optional'],
    cell: ['object', 'optional'],
    align: ['string', 'optional'],
    wrap: ['bool', 'optional'],
    footer: ['string', 'optional'],
  },
  filters: {
    field: ['string', 'required'],
    op: ['string', 'required'],
    text: ['string', 'optional'],
    pattern: ['string', 'optional'],
    cmp: ['string', 'optional'],
    value: ['number', 'optional'],
    from: ['number', 'optional'],
    to: ['number', 'optional'],
    expr: ['string', 'optional'],
  },
  // The tooltip version (#583, T27-016): a line's tooltip mode and sort (the Go `tooltipShape`).
  tooltip: { mode: ['string', 'optional'], sort: ['string', 'optional'] },
} as const satisfies Partial<Record<OptionKey, Record<string, readonly [MemberType, Presence]>>>);

type MemberType = 'string' | 'number' | 'bool' | 'object';
type Presence = 'required' | 'optional';

/** A column's `cell` (the table version, #414; the Go `cellShape`). */
export const OPTION_CELL_MEMBERS = Object.freeze({
  type: ['string', 'required'],
  mode: ['string', 'optional'],
  row: ['bool', 'optional'],
  url: ['string', 'optional'],
  label: ['string', 'optional'],
  pivot: ['string', 'optional'],
} as const satisfies Record<string, readonly [MemberType, Presence]>);

/**
 * A key whose JSON type is a kind's own (the Go `optionShape`): a table's `sort` is an array of
 * `{field, dir}` (the table version, #414); every other kind's is a string.
 */
export const OPTION_KIND_TYPES = Object.freeze({
  table: { sort: { field: ['string', 'required'], dir: ['string', 'required'] } },
} as const satisfies Partial<
  Record<PanelVisKind, Partial<Record<OptionKey, Record<string, readonly [MemberType, Presence]>>>>
>);

/** The keys each kind allows, in `OPTION_ORDER`; any other key is `board.json.unknownKey`. */
export const OPTION_KEYS: Readonly<Record<PanelVisKind, readonly OptionKey[]>> = Object.freeze({
  auto: ['reducer', 'parts', 'target'],
  line: [
    'fillOpacity',
    'gradientMode',
    'stack',
    'stackGroup',
    'drawStyle',
    'lineWidth',
    'lineStyle',
    'dash',
    'showPoints',
    'pointSize',
    'transform',
    'barWidth',
    'barAlignment',
    'lineInterpolation',
    'nulls',
    'connectBelowMs',
    'gapAboveMs',
    'colourBy',
    'tooltip',
  ],
  bars: [],
  heatmap: [],
  stat: [
    'reducer',
    'baselineOffset',
    'sort',
    'orientation',
    'min',
    'max',
    'layout',
    'colourMode',
    'textMode',
    'graphMode',
    'queryType',
  ],
  logs: [
    'mode',
    'wrap',
    'order',
    'rowLabels',
    'level',
    'minimap',
    'prettify',
    'dedupe',
    'patternBaseline',
  ],
  barchart: [
    'reducer',
    'baselineOffset',
    'categoryBy',
    'sort',
    'orientation',
    'valueLabels',
    'min',
    'max',
    // The grouped-bars version (#434, T22 §4.9.2).
    'groupBy',
    // The instant-kinds version (#551, T22-020): the bar chart, pie, bar gauge and histogram.
    'queryType',
    'groupMode',
  ],
  pie: ['reducer', 'categoryBy', 'sort', 'donut', 'labels', 'parts', 'queryType', 'pieStyle'],
  text: ['mode', 'content', 'language'],
  clock: ['zones', 'hourCycle', 'seconds', 'date', 'countdown'],
  boardList: ['sort', 'mode', 'query', 'tag', 'limit'],
  geomap: [
    'reducer',
    'labels',
    'location',
    'size',
    'colour',
    'groupBy',
    'symbol',
    'cluster',
    'wheelZoom',
    'view',
  ],
  stateTimeline: ['mappings', 'showValues', 'rowHeight', 'perPage'],
  table: [
    'sort',
    'labels',
    'groupBy',
    'queryType',
    'rows',
    'reducers',
    'joinBy',
    'columns',
    'filters',
    'footerScope',
    'frozen',
  ],
  bargauge: [
    'reducer',
    'categoryBy',
    'sort',
    'orientation',
    'min',
    'max',
    'mode',
    'queryType',
    'track',
  ],
  histogram: [
    'groupBy',
    'queryType',
    'binMode',
    'binCount',
    'binWidth',
    'scale',
    'groupMode',
    'cumulative',
  ],
  // The gauge version (#430, T22 §4.8.2).
  gauge: ['reducer', 'baselineOffset', 'sort', 'min', 'max', 'layout', 'queryType', 'bands'],
  bullet: [
    'reducer',
    'baselineOffset',
    'sort',
    'orientation',
    'min',
    'max',
    'layout',
    'queryType',
    'target',
  ],
});

/**
 * The keys of one line series' own style (`FieldProps.style`, board spec v34, #565), in
 * `OPTION_ORDER`: a line's options but `colourBy` and `tooltip`, which are the panel's (the Go
 * `lineStyleShape`).
 */
export const LINE_STYLE_KEYS: readonly (keyof LineStyleOptions)[] = OPTION_KEYS.line.filter(
  (k): k is keyof LineStyleOptions & OptionKey => k !== 'colourBy' && k !== 'tooltip',
);

/** The kinds whose OPTION_KEYS hold queryType (T22-020; the last 4 from v29, #551). */
export const INSTANT_KINDS = [
  'stat',
  'table',
  'gauge',
  'bullet',
  'barchart',
  'pie',
  'bargauge',
  'histogram',
] as const satisfies readonly PanelVisKind[];

/** Whether a PromQL panel of `vis` runs one instant query per ref at the window's end. */
export function runsInstant(vis: {
  readonly kind: string;
  readonly options?: VisOptions | undefined;
}): boolean {
  return (
    (INSTANT_KINDS as readonly string[]).includes(vis.kind) && vis.options?.queryType === 'instant'
  );
}

/** A saved instant the panel cannot run: its language is LogQL (no LogQL instant route). */
export function instantIgnored(vis: Parameters<typeof runsInstant>[0], lang: string): boolean {
  return lang === 'logql' && runsInstant(vis);
}

/**
 * The allowed values of the enum keys; `orientation` also allows `auto` on stat. `sort` and `mode`
 * are shared: a board list takes `boardListSort` and `boardListMode` instead (the Go
 * `boardListSorts`, `boardListModes`), and a geomap's `labels` takes `geomapLabels`.
 */
export const OPTION_VALUES = Object.freeze({
  reducer: ['last', 'first', 'mean', 'min', 'max', 'sum', 'count'],
  baselineOffset: ['1h', '1d', '7d', '28d'],
  sort: ['valueDesc', 'valueAsc', 'label', 'none'],
  orientation: ['horizontal', 'vertical'],
  statOrientation: ['auto', 'horizontal', 'vertical'],
  labels: ['percent', 'value', 'name', 'none'],
  // The pie-style version (T22 §6.5.3), in the order the editor lists them; absent = `dial`.
  pieStyle: ['clean', 'dial', 'raised', '3d'],
  layout: ['single', 'grid'],
  colourMode: ['value', 'background', 'none'],
  textMode: ['auto', 'value', 'valueAndName', 'name'],
  graphMode: ['sparkline', 'none'],
  mode: ['markdown', 'code'],
  language: ['plaintext', 'json', 'yaml', 'sql', 'promql', 'logql', 'go', 'shell'],
  hourCycle: ['auto', 'h12', 'h23'],
  after: ['countUp', 'hide'],
  boardListMode: ['starred', 'recent', 'search', 'tag'],
  boardListSort: ['default', 'incidents'],
  geomapLabels: ['auto', 'none'],
  gazetteer: ['country', 'region', 'iata', 'cloud'],
  sizeBy: ['value', 'fixed'],
  colour: ['group', 'state'],
  symbol: ['circle', 'square', 'triangle', 'diamond'],
  order: ['newest', 'oldest'],
  level: ['tag', 'none'],
  queryType: ['range', 'instant'],
  dedupe: ['off', 'exact', 'numbers', 'signature'],
  // The log-patterns version (#376, T26 §5.3): a Logs panel's view and patterns baseline.
  logMode: ['lines', 'patterns'],
  patternBaseline: ['prev', '1d', '7d'],
  showValues: ['auto', 'always', 'never'],
  // The table version (#414, T22 §4.7.8): the table's and the bar gauge's own values.
  rows: ['series', 'time'],
  tableLabels: ['columns', 'name'],
  footerScope: ['filtered', 'all'],
  sortDir: ['asc', 'desc'],
  align: ['auto', 'left', 'right', 'center'],
  footer: ['sum', 'mean', 'min', 'max', 'count', 'p95', 'last'],
  filterOp: ['contains', 'regex', 'cmp', 'between', 'expr'],
  cmp: ['>', '>=', '<', '<=', '=', '!='],
  bargaugeSort: ['valueDesc', 'valueAsc', 'label', 'none', 'worst'],
  bargaugeMode: ['basic', 'gradient', 'lcd'],
  backgroundMode: ['basic', 'gradient'],
  pivot: ['explore', 'logs', 'traces', 'profiles', 'entity', 'labelFilter'],
  cellType: [
    'auto',
    'colorText',
    'colorBackground',
    'gauge',
    'sparkline',
    'json',
    'tags',
    'markdown',
    'image',
    'link',
    'action',
    'entity',
    'state',
    'heatmap',
    'delta',
    'pivots',
  ],
  gradientMode: ['none', 'opacity', 'hue', 'scheme'],
  stack: ['none', 'normal', 'percent'],
  binMode: ['auto', 'count', 'width'],
  scale: ['linear', 'log'],
  // A histogram's (T21 §5); a bar chart's are `barGroupMode` (the grouped-bars version, #434).
  groupMode: ['stack', 'overlay'],
  barGroupMode: ['grouped', 'stacked', 'percent'],
  cumulative: ['none', 'cdf', 'ecdf'],
  drawStyle: ['line', 'bars', 'points'],
  lineStyle: ['solid', 'dash', 'dot'],
  showPoints: ['auto', 'always', 'never'],
  transform: ['none', 'negativeY'],
  barAlignment: ['before', 'centre', 'after'],
  lineInterpolation: ['linear', 'smooth', 'stepBefore', 'stepAfter'],
  nulls: ['gap', 'connect', 'zero'],
  colourBy: ['auto', 'series', 'value', 'thresholds'],
  // A line's tooltip (the tooltip version, #583, T27-016; the Go `tooltipModes`, `tooltipSorts`).
  tooltipMode: ['single', 'all', 'hidden'],
  tooltipSort: ['none', 'asc', 'desc'],
} as const satisfies Record<string, readonly string[]>);

/** A line's stack group (board spec v20, T27 §6; the Go `stackGroupPattern`): 1 to 40 characters. */
export const STACK_GROUP = /^[A-Za-z0-9 _-]{1,40}$/;

/** The table's limits (the table version, #414; the Go `maxTable…` constants). */
export const TABLE_LIMITS = Object.freeze({
  reducers: 7,
  joinBy: 8,
  columns: 256,
  fieldRunes: 256,
  minWidth: 48,
  maxWidth: 800,
  sorts: 3,
  filters: 32,
  frozen: 3,
  filterRunes: 1024,
  patternRunes: 256,
  urlRunes: 2048,
  cellLabel: 256,
} as const);

/** A histogram's bins (T21 §5): binCount 1…200 (default 20); 0 < binWidth ≤ 1e15. */
export const HIST_BINS = Object.freeze({
  maxCount: 200,
  defaultCount: 20,
  maxWidth: 1e15,
} as const);

/** `|min|` and `|max|` are at most this. */
export const MAX_OPTION_ABS = 1e15;

/** A geomap's marker radii (CSS px): 2 ≤ min ≤ max ≤ 40, defaults 4 and 20 (the Go `geoSize*`). */
export const GEO_SIZE = Object.freeze({ min: 2, max: 40, defaultMin: 4, defaultMax: 20 } as const);
/** A geomap's view bounds (ADR-0027): |lat| ≤ 85.0511, −180 ≤ lon < 180, 0 ≤ zoom ≤ 14. */
export const GEO_VIEW = Object.freeze({
  maxLat: 85.0511,
  minLon: -180,
  lonEnd: 180,
  maxZoom: 14,
} as const);

/** A Logs panel shows at most this many row labels (board spec v12; the Go `maxRowLabels`). */
export const MAX_ROW_LABELS = 8;

/** A board list's search text is at most this many characters (the Go `maxBoardQueryRunes`). */
export const MAX_BOARD_QUERY = 100;
/** A board list shows this many rows at a time, `min` to `max` (the Go `minBoardLimit`, `maxBoardLimit`). */
export const BOARD_LIMIT = Object.freeze({ min: 1, max: 50 } as const);

/**
 * The kinds a stored spec may name that this version does not draw yet: such a panel sends no
 * query and shows `panel.kindUnavailable`. The bar chart left it in #173 Part 3b, the pie in I3 (#175),
 * the geomap in #234 Part 3, the bar gauge in #415, the gauge and the bullet in #431.
 */
export const PENDING_KINDS: ReadonlySet<PanelVisKind> = new Set<PanelVisKind>([]);

export interface BarchartOptions {
  readonly reducer: Reducer;
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly categoryBy: string;
  readonly sort: Sort;
  readonly orientation: 'horizontal' | 'vertical';
  readonly valueLabels: boolean;
  readonly min: number | undefined;
  readonly max: number | undefined;
  /** The group label (T22 §4.9); null = ungrouped. */
  readonly groupBy: string | null;
  readonly groupMode: GroupMode;
}

export interface StatOptions {
  readonly reducer: Reducer;
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly sort: Sort;
  readonly orientation: 'auto' | 'horizontal' | 'vertical';
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly layout: 'single' | 'grid';
  readonly colourMode: 'value' | 'background' | 'none';
  readonly textMode: 'auto' | 'value' | 'valueAndName' | 'name';
  readonly graphMode: 'sparkline' | 'none';
  readonly queryType: 'range' | 'instant';
}

/** A gauge's options (T22 §4.8.2) with their defaults (`gaugeOptions`). */
export interface GaugeOptions {
  readonly reducer: Reducer;
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly sort: Sort;
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly layout: 'single' | 'grid';
  readonly queryType: 'range' | 'instant';
  readonly bands: boolean;
}

/** A bullet's options (T22 §4.8.2) with their defaults (`bulletOptions`). */
export interface BulletOptions {
  readonly reducer: Reducer;
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly sort: Sort;
  readonly orientation: 'horizontal' | 'vertical';
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly layout: 'single' | 'grid';
  readonly queryType: 'range' | 'instant';
  readonly target: number | null;
}

/** A bar gauge's options (T22 §4.7.8) with their defaults (`bargaugeOptions`). */
export interface BargaugeOptions {
  readonly reducer: Reducer;
  readonly categoryBy: string;
  readonly sort: Sort | 'worst';
  readonly orientation: 'horizontal' | 'vertical';
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly mode: 'basic' | 'gradient' | 'lcd';
  readonly track: boolean;
}

export { optionValueValid };

/**
 * A geomap's location option as `locate` reads it (T24 §5.11): the members of its mode only; a
 * valid stored value always has them.
 */
function locationOf(l: NonNullable<VisOptions['location']>): LocationOption {
  switch (l.mode) {
    case 'auto':
      return { mode: 'auto' };
    case 'coords':
      return { mode: 'coords', lat: l.lat ?? '', lon: l.lon ?? '' };
    case 'geohash':
      return { mode: 'geohash', field: l.field ?? '' };
    case 'lookup':
      return {
        mode: 'lookup',
        field: l.field ?? '',
        gazetteer: l.gazetteer ?? 'country',
        ...(l.country === undefined ? {} : { country: l.country }),
      };
  }
}

/**
 * A geomap's options with the T24 §5.15 defaults (plan #234 Part 1 §3.3): auto location, `last`,
 * size by value 4–20, group colour, no group label, circles, auto labels, clustering and wheel
 * zoom on, and no stored view (fit). A null `groupBy` or `view` is the default. `o` is valid.
 */
export function geomapOptions(o: VisOptions | undefined): GeomapOptions {
  const size = o?.size;
  const view = o?.view ?? null;
  return {
    location: o?.location === undefined ? { mode: 'auto' } : locationOf(o.location),
    reducer: o?.reducer ?? 'last',
    size: {
      by: size?.by ?? 'value',
      min: size?.min ?? GEO_SIZE.defaultMin,
      max: size?.max ?? GEO_SIZE.defaultMax,
    },
    colour: o?.colour ?? 'group',
    groupBy: o?.groupBy ?? null,
    symbol: o?.symbol ?? 'circle',
    labels: o?.labels === 'none' ? 'none' : 'auto',
    cluster: o?.cluster ?? true,
    wheelZoom: o?.wheelZoom ?? true,
    view: view === null ? null : { lat: view.lat, lon: view.lon, zoom: view.zoom },
  };
}

/**
 * The options of `o` that `kind` allows with a valid value (`optionValueValid`, T22 §6.1, plan
 * #173 Part 3a §3.9); then `max` is dropped when min ≥ max, and `textMode` when it is `value` with
 * the `grid` layout, `gradientMode` without `fillOpacity`, `dash` without the `dash` line style and `connectBelowMs` without `nulls` `connect`; a bar chart's `groupBy` equal to
 * its non-empty `categoryBy`, then its `groupMode` without `groupBy`. Undefined when none is left.
 */
export function keepOptions(kind: PanelVisKind, o: VisOptions | undefined): VisOptions | undefined {
  if (o === undefined) return undefined;
  const kept: Record<string, unknown> = Object.fromEntries(
    Object.entries(o).filter(([k, v]) => optionValueValid(kind, k as OptionKey, v)),
  );
  const { min, max } = kept as VisOptions;
  if (min !== undefined && max !== undefined && min >= max) delete kept['max'];
  // A target outside the kept [min, max] (the gauge version, #430).
  const target = (kept as VisOptions).target;
  if (target !== undefined && !validTarget(target, min, kept['max'] as number | undefined)) {
    delete kept['target'];
  }
  if (kept['textMode'] === 'value' && kept['layout'] === 'grid') delete kept['textMode'];
  // A gradient without its fill opacity is invalid (board spec v20), and a dash without the
  // dash line style (v22).
  if (kept['fillOpacity'] === undefined) delete kept['gradientMode'];
  if (kept['lineStyle'] !== 'dash') delete kept['dash'];
  // A connect span without connect is invalid (v23).
  if (kept['nulls'] !== 'connect') delete kept['connectBelowMs'];
  // A bar chart's groupBy equal to its category label, then a groupMode without groupBy (v30).
  if (kind === 'barchart') {
    const cb = kept['categoryBy'];
    if (typeof cb === 'string' && cb !== '' && kept['groupBy'] === cb) delete kept['groupBy'];
    if (kept['groupBy'] === undefined || kept['groupBy'] === null) delete kept['groupMode'];
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * `vis` with `kind`: thresholds (not on a state timeline) and legend kept, options reduced to the
 * keys the new kind allows (`keepOptions`), the axes to the ones it keeps (`keepAxes`, board spec
 * v24), and the `options` and `axes` members omitted when none is left.
 */
export function withKind(vis: DataPanelSpec['vis'], kind: DataVisKind): DataPanelSpec['vis'] {
  // A state timeline has no thresholds (its states are its mappings'), nor a histogram (its
  // value axis holds bins); they are dropped on the change to either (T21 §5).
  const { options, axes, fields, ...all } = vis;
  const { thresholds, ...unthresholded } = all;
  const rest =
    kind === 'stateTimeline' || kind === 'histogram' || thresholds === undefined
      ? unthresholded
      : all;
  const kept = keepOptions(kind, options);
  const keptAxes = keepAxes(kind, axes);
  // Board spec v31 (#421): line and stat keep their field configuration, minus what a stat refuses.
  const keptFields = keepFields(kind, fields);
  return {
    ...rest,
    kind,
    ...(kept === undefined ? {} : { options: kept }),
    ...(keptAxes === undefined ? {} : { axes: keptAxes }),
    ...(keptFields === undefined ? {} : { fields: keptFields }),
  };
}

/**
 * Whether `v` is a chart's sort (`OPTION_VALUES.sort`): the stored `sort` may hold a board list's
 * value, which the validator refuses on a chart; a reader falls back to its default.
 */
export function isChartSort(v: unknown): v is Sort {
  return (OPTION_VALUES.sort as readonly unknown[]).includes(v);
}

/**
 * A bar chart's options with the T22 §6.1 defaults: `last`, no baseline, `''` (the effective
 * label), `valueDesc`, `horizontal` and value labels on; min and max absent (auto); ungrouped
 * (`groupBy` absent, null or `''`) and `grouped` (T22 §4.9.2).
 */
export function barchartOptions(o: VisOptions | undefined): BarchartOptions {
  return {
    reducer: o?.reducer ?? 'last',
    baselineOffset: o?.baselineOffset ?? null,
    categoryBy: o?.categoryBy ?? '',
    sort: isChartSort(o?.sort) ? o.sort : 'valueDesc',
    orientation: o?.orientation === 'vertical' ? 'vertical' : 'horizontal',
    valueLabels: o?.valueLabels ?? true,
    min: o?.min,
    max: o?.max,
    groupBy: o?.groupBy === undefined || o.groupBy === '' ? null : o.groupBy,
    groupMode: isBarGroupMode(o?.groupMode) ? o.groupMode : 'grouped',
  };
}

/** Whether `v` is a bar chart's group mode (`OPTION_VALUES.barGroupMode`). */
function isBarGroupMode(v: unknown): v is GroupMode {
  return (OPTION_VALUES.barGroupMode as readonly unknown[]).includes(v);
}

/**
 * A stat's options with the T22 §6.1 defaults: `last`, no baseline, `valueDesc`, `auto`
 * orientation, min and max absent (auto), `single`, `value` colour, `auto` text, `sparkline` and a
 * `range` query. A stat's orientation is `auto` unless set (a bar chart's `horizontal` default does
 * not apply).
 */
export function statOptions(o: VisOptions | undefined): StatOptions {
  const orientation = o?.orientation;
  return {
    reducer: o?.reducer ?? 'last',
    baselineOffset: o?.baselineOffset ?? null,
    sort: isChartSort(o?.sort) ? o.sort : 'valueDesc',
    orientation: orientation === 'horizontal' || orientation === 'vertical' ? orientation : 'auto',
    min: o?.min,
    max: o?.max,
    layout: o?.layout ?? 'single',
    colourMode: o?.colourMode ?? 'background',
    textMode: o?.textMode ?? 'auto',
    graphMode: o?.graphMode ?? 'sparkline',
    queryType: o?.queryType ?? 'range',
  };
}

/**
 * A bar gauge's options with the T22 §4.7.8 defaults: `last`, `''` (the effective label),
 * `valueDesc`, `horizontal`, min and max absent (auto), `gradient` and the track on.
 */
export function bargaugeOptions(o: VisOptions | undefined): BargaugeOptions {
  const sort = o?.sort;
  return {
    reducer: o?.reducer ?? 'last',
    categoryBy: o?.categoryBy ?? '',
    sort: sort === 'worst' || isChartSort(sort) ? sort : 'valueDesc',
    orientation: o?.orientation === 'vertical' ? 'vertical' : 'horizontal',
    min: o?.min,
    max: o?.max,
    mode: o?.mode === 'basic' || o?.mode === 'lcd' ? o.mode : 'gradient',
    track: o?.track ?? true,
  };
}

/**
 * A gauge's options with the T22 §4.8.2 defaults: the stat's `last`, no baseline, `valueDesc`,
 * min and max absent (auto), `single`, a `range` query, and the band ring on.
 */
export function gaugeOptions(o: VisOptions | undefined): GaugeOptions {
  return {
    reducer: o?.reducer ?? 'last',
    baselineOffset: o?.baselineOffset ?? null,
    sort: isChartSort(o?.sort) ? o.sort : 'valueDesc',
    min: o?.min,
    max: o?.max,
    layout: o?.layout ?? 'single',
    queryType: o?.queryType ?? 'range',
    bands: o?.bands ?? true,
  };
}

/**
 * A bullet's options with the T22 §4.8.2 defaults: the stat's `last`, no baseline, `valueDesc`,
 * `horizontal`, min and max absent (auto), `single`, a `range` query and no target.
 */
export function bulletOptions(o: VisOptions | undefined): BulletOptions {
  return {
    reducer: o?.reducer ?? 'last',
    baselineOffset: o?.baselineOffset ?? null,
    sort: isChartSort(o?.sort) ? o.sort : 'valueDesc',
    orientation: o?.orientation === 'vertical' ? 'vertical' : 'horizontal',
    min: o?.min,
    max: o?.max,
    layout: o?.layout ?? 'single',
    queryType: o?.queryType ?? 'range',
    target: o?.target ?? null,
  };
}

/** A histogram's options as the worker reads them (T21 §5), without the panel unit. */
export interface HistogramPanelOptions {
  readonly binMode: 'auto' | 'count' | 'width';
  readonly binCount: number;
  readonly binWidth: number | null;
  readonly scale: 'linear' | 'log';
  readonly groupBy: string | null;
  readonly groupMode: 'stack' | 'overlay';
  readonly cumulative: 'none' | 'cdf' | 'ecdf';
}

/**
 * A histogram's options with the T21 §5 defaults: auto bins (20 when counted), no width, a linear
 * axis, no groups ('' and null are none), stacked, no cumulative curve. `o` is valid.
 */
export function histogramOptions(o: VisOptions | undefined): HistogramPanelOptions {
  const binMode = o?.binMode ?? 'auto';
  const groupBy = o?.groupBy ?? null;
  return {
    binMode,
    binCount:
      binMode === 'count' ? (o?.binCount ?? HIST_BINS.defaultCount) : HIST_BINS.defaultCount,
    binWidth: binMode === 'width' ? (o?.binWidth ?? null) : null,
    scale: o?.scale ?? 'linear',
    groupBy: groupBy === '' ? null : groupBy,
    groupMode: o?.groupMode === 'overlay' ? 'overlay' : 'stack',
    cumulative: o?.cumulative ?? 'none',
  };
}
