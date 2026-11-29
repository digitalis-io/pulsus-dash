/**
 * Panel options (board spec v3; T22 §6.1, plan #173 Part 1 §3.3 and §3.6; the widget keys by board
 * spec v5, plan #198 Part 1, T24 §5.1; the board list keys by v6, plan #216 Part 1, T24 §5.5; the
 * geomap keys by v7, plan #234 Part 1 §3.3, T24 §5.15; the log display keys by v12, #298; the stat's queryType by v14, #292;
 * the histogram's keys by v21, #208, T21 §5): the
 * keys each kind allows, their types, members and values, the kinds not drawn yet, a kind change
 * (valid values only, #173 Part 3a), and the bar chart's defaults. The Go tables
 * (`server/internal/spec/shape.go`, `validate.go`) are the same; both
 * suites compare them with `api/fixtures/board-spec/option-keys.json`.
 */
import type { DataPanelSpec, DataVisKind, PanelVisKind, VisOptions } from '../api/types';
import type { Reducer } from '../data/frames';
import type { GeomapOptions } from '../vis/geo/frame';
import type { LocationOption } from '../vis/geo/locate';
// A cycle with `spec.ts`, safe: neither module reads the other's bindings while it loads.
import { optionValueValid } from './spec';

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
  'binMode',
  'binCount',
  'binWidth',
  'scale',
  'groupMode',
  'cumulative',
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
  binMode: 'string',
  binCount: 'number',
  binWidth: 'number',
  scale: 'string',
  groupMode: 'string',
  cumulative: 'string',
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
 * The geomap's object keys (board spec v7; the Go `locationShape`, `sizeShape`, `viewShape`): each
 * member's JSON type and whether it is required.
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
} as const satisfies Partial<
  Record<OptionKey, Record<string, readonly ['string' | 'number', 'required' | 'optional']>>
>);

/** The keys each kind allows, in `OPTION_ORDER`; any other key is `board.json.unknownKey`. */
export const OPTION_KEYS: Readonly<Record<PanelVisKind, readonly OptionKey[]>> = Object.freeze({
  auto: ['reducer', 'parts'],
  line: [],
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
  logs: ['wrap', 'order', 'rowLabels', 'level'],
  barchart: [
    'reducer',
    'baselineOffset',
    'categoryBy',
    'sort',
    'orientation',
    'valueLabels',
    'min',
    'max',
  ],
  pie: ['reducer', 'categoryBy', 'sort', 'donut', 'labels', 'parts'],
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
  histogram: ['groupBy', 'binMode', 'binCount', 'binWidth', 'scale', 'groupMode', 'cumulative'],
});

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
  binMode: ['auto', 'count', 'width'],
  scale: ['linear', 'log'],
  groupMode: ['stack', 'overlay'],
  cumulative: ['none', 'cdf', 'ecdf'],
} as const satisfies Record<string, readonly string[]>);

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
 * query and shows `panel.kindUnavailable`. The bar chart left it in #173 Part 3b; pie leaves in I3,
 * the geomap in #234 Part 3.
 */
export const PENDING_KINDS: ReadonlySet<PanelVisKind> = new Set<PanelVisKind>(['pie']);

export interface BarchartOptions {
  readonly reducer: Reducer;
  readonly baselineOffset: NonNullable<VisOptions['baselineOffset']> | null;
  readonly categoryBy: string;
  readonly sort: Sort;
  readonly orientation: 'horizontal' | 'vertical';
  readonly valueLabels: boolean;
  readonly min: number | undefined;
  readonly max: number | undefined;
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
 * the `grid` layout. Undefined when none is left.
 */
export function keepOptions(kind: PanelVisKind, o: VisOptions | undefined): VisOptions | undefined {
  if (o === undefined) return undefined;
  const kept: Record<string, unknown> = Object.fromEntries(
    Object.entries(o).filter(([k, v]) => optionValueValid(kind, k as OptionKey, v)),
  );
  const { min, max } = kept as VisOptions;
  if (min !== undefined && max !== undefined && min >= max) delete kept['max'];
  if (kept['textMode'] === 'value' && kept['layout'] === 'grid') delete kept['textMode'];
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * `vis` with `kind`: thresholds and legend kept, options reduced to the keys the new kind allows
 * (`keepOptions`), and the `options` member omitted when none is left.
 */
export function withKind(vis: DataPanelSpec['vis'], kind: DataVisKind): DataPanelSpec['vis'] {
  // A histogram has no thresholds (T21 §5): they are dropped on the change to it.
  const { options, ...all } = vis;
  const { thresholds, ...unthresholded } = all;
  const rest = kind === 'histogram' || thresholds === undefined ? unthresholded : all;
  const kept = keepOptions(kind, options);
  return kept === undefined ? { ...rest, kind } : { ...rest, kind, options: kept };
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
 * label), `valueDesc`, `horizontal` and value labels on; min and max absent (auto).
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
    groupMode: o?.groupMode ?? 'stack',
    cumulative: o?.cumulative ?? 'none',
  };
}
