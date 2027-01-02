/**
 * Board spec v33 on the client (plan #61 Part B §3.5; v2 by plan #64 Part B §3.2, v3 by plan #173
 * Part 1 §3.2–3.4, v4 by plan #215 §3.7: tags, accepted and kept; v5 by plan #198 Part 1 §4.1:
 * widgets, query optional, text and clock; v6 by plan #216 Part 1 §4.1: the board list; v7 by plan
 * #234 Part 1 §3.3: the geomap; v8, the units version, by #290 §3.1: `vis.unit`; v9, the variables
 * version, by #289; v10, the legend-name version, by #204: `vis.legendFormat`; v11, the
 * legend-list version, by #295: the list legend; v12, the log-display version, by #298: a Logs
 * panel's options; v13, the refresh-zone version, by #294: `refresh`, `timeZone`; v14, the stat-instant version,
 * by #292: a stat's `options.queryType`; v15, the multi-query version, by #204: `queries` A–D; v16,
 * the log-view version, by #370: a Logs panel's `minimap` and `prettify`, bools without a rule; v17,
 * the log-dedupe version, by #372: a Logs panel's `dedupe`; v18, the state-timeline version, by
 * #170: the kind `stateTimeline` and its options; v19, the table version, by #414: the kinds
 * `table` and `bargauge` and their options; v20, the style version, by #405: a line's
 * `fillOpacity`, `gradientMode`, `stack` and `stackGroup`; v21, the histogram version, by #208:
 * the kind `histogram` and its options; v22, the draw-style version, by #406: a line's
 * `drawStyle`, `lineWidth`, `lineStyle`, `dash`, `showPoints`, `pointSize`, `transform`, `barWidth`
 * and `barAlignment`; v23, the interpolation version, by #407: a line's `lineInterpolation`,
 * `nulls`, `connectBelowMs` and `gapAboveMs`; v24, the axes version, by #408: `vis.axes`; v25, the
 * table-instant version: a table's `options.queryType`; v26, the gauge version, by #430: the kinds
 * `gauge` and `bullet`, a bullet's `target` and a gauge's `bands`; v27, the colour-by version, by
 * #484: a line's `colourBy`; v28, the rank version, by #543: a query's `rankBy`; v29, the
 * instant-kinds version, by #551: `options.queryType` on a bar chart, pie, bar gauge and
 * histogram; v30, the grouped-bars version, by #434: a bar chart's `groupBy` and `groupMode`;
 * v31, the field-config version, by #421: a line's and stat's `vis.fields`; v32, the tooltip
 * version, by #583: a line's `options.tooltip`; v33, the log-patterns version, by #376: a Logs
 * panel's `mode` (lines or patterns) and `patternBaseline`; v37, the min-step version, by #888: a
 * query's `dataInterval` and a panel's `minStep`; v38, the all-listed version, by #888: a variable's
 * `allMode`; v39, the tile-fields version, by #565: `vis.fields` on a gauge, bullet, bar gauge, bar chart
 * and pie; v40, the description version, by #888: a panel's `description`; v41, the
 * legend-table version, by #888: a legend table's `placement` and `columns`, and the `sort` of a table or a list;
 * v42, the field-colour version, by #888: a field's own `colour`;
 * v43, the field-mappings version, by #423: a field's value `mappings`; v44, the field-thresholds version, by #422: a
 * field's own `thresholds`, and their `mode` percent; v45, the colour-by-value version, by #422: a bar gauge's `colour` by value and for
 * all of its bars; v46, the text version, by #888: the variable kind `text` and its `pattern`): the server's validator
 * (`server/internal/spec/shape.go`, `validate.go`) ported to parsed JSON, canonical JSON and panel
 * ids. The two are held together by the shared fixtures `api/fixtures/board-spec/`.
 *
 * Conditions of the JSON text that do not survive `JSON.parse` are not checked here: invalid JSON,
 * a duplicate key, and an integer written as `1e2` or `6.0` (the server rejects those; the client
 * only ever sends `JSON.stringify` output).
 */
import { listed } from './listed';
import { isInterval } from './stepInterval';
import { MAX_PANEL_QUERIES, QUERY_REFS } from './panelQueries';
import { RANK_BY } from './rank';
import { checkVariables } from './variablesSpec';
import type {
  BoardSpec,
  ClockZone,
  FieldError,
  GridPos,
  LineStyleOptions,
  PanelAxes,
  PanelAxis,
  PanelSpec,
  PanelVisKind,
  VisOptions,
  WidgetPanelSpec,
} from '../api/types';
import { isWidgetKind } from '../widgets/kinds';
import {
  mappingIssue,
  MAX_MAPPINGS,
  PER_PAGE_MAX,
  ROW_HEIGHT_MAX,
  ROW_HEIGHT_MIN,
} from '../vis/valueMappings';
import { FILTER_LABEL } from '../state/boardParams';
import { REFRESH_INTERVALS } from '../state/contextSearch';
import type { Thresholds } from '../vis/thresholds';
import { AXIS_LABEL_MAX, AXIS_LIMIT, AXIS_MEMBERS, AXIS_PLACEMENTS, axisScaleValid } from './axes';
import { checkFields, MAX_THRESHOLD_STEPS, PERCENT_KINDS } from './fields';
import { isLegendFormat } from '../vis/legendFormat';
import { SHOWN } from './shown';
import { COLUMN_UNIT_IDS, isUnitSuffix, UNIT_IDS } from '../vis/units';
import { fits, overlaps } from './layout';
import {
  BOARD_LIMIT,
  GEO_SIZE,
  GEO_VIEW,
  HIST_BINS,
  MAX_BOARD_QUERY,
  MAX_OPTION_ABS,
  MAX_ROW_LABELS,
  OPTION_KEYS,
  OPTION_MEMBERS,
  OPTION_CELL_MEMBERS,
  OPTION_KIND_TYPES,
  OPTION_NULLABLE,
  OPTION_OBJECT_MEMBERS,
  OPTION_TYPES,
  LINE_STYLE_KEYS,
  OPTION_VALUES,
  STACK_GROUP,
  TABLE_LIMITS,
  type OptionKey,
} from './options';

export const MAX_PANELS = 200;
export const MAX_SECTIONS = 50;
export const MAX_TITLE = 200;
/** A panel's description, in code points (the Go `maxDescription`). */
export const MAX_DESCRIPTION = 2000;
export const MAX_QUERY_BYTES = 16384;
/** At most this many board tags (T24-029; the Go `maxBoardTags`). */
export const MAX_BOARD_TAGS = 16;
/** A board tag: the OpenAPI `AnnotationTag` (the Go `tagPattern`). */
export const TAG_PATTERN = /^[a-z0-9][a-z0-9_.:/-]{0,63}$/;
/** A text widget's content is at most this many UTF-8 bytes (T24 §5.1; the Go `maxContentBytes`). */
export const MAX_CONTENT_BYTES = 65536;
/** A clock has 1 to this many zones (the Go `maxZones`). */
export const MAX_ZONES = 12;
/** A zone's tz is at most this many bytes, and a zone or countdown label this many characters. */
const MAX_ZONE_NAME_BYTES = 64;
const MAX_WIDGET_LABEL = 64;
/**
 * The form of a zone name (the Go `tzName`). Whether it exists is the server's check, on writes
 * only, against the zone names of its build (plan #198 Part 1 §4.1): the client knows no zone list.
 */
/** A board's saved zone meaning the viewer's own (board spec v13, #294; the Go `browserZone`). */
export const BROWSER_ZONE = 'browser';
export const TZ_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;
const RFC3339_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

/** The days of `month` (1–12) of `year`, Gregorian. */
function daysIn(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Whether `s` is an RFC 3339 date-time with an offset (`Z` or ±hh:mm) naming a real time: the Go
 * `validRFC3339Offset`, digit for digit (month 1–12, day 1 to the month's length, hour 0–23,
 * minute and second 0–59, offset at most 23:59).
 */
export function isRfc3339Offset(s: string): boolean {
  const m = RFC3339_OFFSET.exec(s);
  if (m === null) return false;
  const n = (i: number): number => Number(m[i] ?? '0');
  const [year, month, day] = [n(1), n(2), n(3)];
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return false;
  return n(4) <= 23 && n(5) <= 59 && n(6) <= 59 && n(9) <= 23 && n(10) <= 59;
}
/** At most this many field errors per spec, in document order. */
export const MAX_FIELD_ERRORS = 50;
/**
 * A threshold value is 0, or finite with `MIN_THRESHOLD_ABS <= |v| <= MAX_THRESHOLD_ABS`: far
 * inside the range where the value-axis ticks are safe at both ends (#97). The Go
 * `minThresholdAbs` and `maxThresholdAbs` have the same values.
 */
export const MIN_THRESHOLD_ABS = 1e-9;
export const MAX_THRESHOLD_ABS = 1e15;

const QUERY_LANGS: readonly string[] = ['promql', 'logql'];
/** A query's rankBy values (board spec v28, #543; the Go `rankStats`). */
const RANK_STATS: readonly string[] = RANK_BY;
/** A multi-query panel's ref as parsed: unvalidated JSON. */
interface RefShape {
  readonly ref: string;
  readonly lang: string;
  readonly text: string;
  readonly legendFormat?: string;
  readonly rankBy?: string;
  readonly dataInterval?: string;
}
/** A multi-query panel's ref languages (board spec v15, the Go `refLangs`). */
const REF_LANGS: readonly string[] = ['promql', 'logql', 'expression'];
/** Two or more refs are `queries`; one is `query` (the Go `minPanelQueries`). */
const MIN_PANEL_QUERIES = 2;
const VIS_KINDS: readonly string[] = [
  'auto',
  'line',
  'bars',
  'heatmap',
  'stat',
  'logs',
  'barchart',
  'pie',
  'text',
  'clock',
  'boardList',
  'geomap',
  'stateTimeline',
  'table',
  'bargauge',
  'histogram',
  'gauge',
  'bullet',
];
/** Whether this version of the page knows a panel of `kind`: a newer server may have accepted others. */
export const isVisKind = (kind: string): boolean => VIS_KINDS.includes(kind);
const TIME_PATTERN =
  /^(now|now\/d|now-[1-9][0-9]{0,4}[smhdw]|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?(Z|[+-]\d{2}:\d{2}))$/;
const ID_PATTERN = /^[a-z0-9-]{1,40}$/;
const DIRECTIONS: readonly string[] = ['above', 'below'];
const MODES: readonly string[] = ['percent'];
const STEP_STATES: readonly string[] = ['watch', 'degraded', 'failing'];
const LEGEND_MODES: readonly string[] = ['table', 'list', 'hidden'];
/** A list legend's placements and values (board spec v11, #295; the Go `legendPlacements`, `legendValues`). */
const LEGEND_PLACEMENTS: readonly string[] = ['bottom', 'right'];
const LEGEND_VALUES: readonly string[] = ['last', 'none'];
/** The columns of a legend table in the order they stand in, what a legend is sorted by, and how (board spec v41, #888; the
 * Go `legendColumns`, `legendSorts`, `legendOrders`). Here, not in `legend.ts`, which loads with a board. */
export const LEGEND_COLUMNS = ['min', 'mean', 'max', 'last'] as const;
const LEGEND_SORTS: readonly string[] = ['series', ...LEGEND_COLUMNS];
const LEGEND_ORDERS: readonly string[] = ['asc', 'desc'];
/** Only Go's `unicode.IsSpace` characters (what the server's `strings.TrimSpace` trims). */
const BLANK = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;

/** `rawObject`: an object checked when the enclosing object closes (vis.options, `shape.go`). */
type Kind = 'string' | 'bool' | 'int' | 'number' | 'array' | 'object' | 'rawObject';

interface ValueType {
  kind: Kind;
  shape?: readonly Field[];
  elem?: ValueType;
  /** JSON null is accepted (board spec v7: the geomap's `groupBy` and `view`). */
  nullable?: boolean;
}

interface Field {
  name: string;
  required: boolean;
  type: ValueType;
}

const tString: ValueType = { kind: 'string' };
const tBool: ValueType = { kind: 'bool' };
const tInt: ValueType = { kind: 'int' };
const tNumber: ValueType = { kind: 'number' };
const obj = (shape: readonly Field[]): ValueType => ({ kind: 'object', shape });
const req = (name: string, type: ValueType): Field => ({ name, required: true, type });
const opt = (name: string, type: ValueType): Field => ({ name, required: false, type });

let lineStyleShape: readonly Field[] | null = null;
/** A line series' own style (`shape.go` `lineStyleShape`), built at first use as the options are. */
const tLineStyle: ValueType = {
  kind: 'object',
  get shape() {
    return (lineStyleShape ??= LINE_STYLE_KEYS.map((k) => opt(k, optionValueType(k))));
  },
};

/** A state timeline value mapping (board spec v18; the Go `mappingShape`). */
const MAPPING_SHAPE: readonly Field[] = [
  req(
    'match',
    obj([req('kind', tString), opt('value', tNumber), opt('from', tNumber), opt('to', tNumber)]),
  ),
  req('text', tString),
  req('colour', mappedColour()),
];
/** A field's value mapping (board spec v43, `shape.go` `fieldMappingShape`). */
const FIELD_MAPPING_SHAPE: readonly Field[] = [
  req(
    'match',
    obj([
      req('kind', tString),
      ...['value', 'gt', 'gte', 'lt', 'lte'].map((k) => opt(k, tNumber)),
      ...['text', 'pattern'].map((k) => opt(k, tString)),
    ]),
  ),
  opt('text', tString),
  opt('colour', mappedColour()),
];
/** A mapping's colour (`shape.go` `mappedColourShape`). */
function mappedColour() {
  return obj([req('role', tString), opt('state', tString), opt('index', tNumber)]);
}
/** The mappings' members flattened by dots (`option-keys.json` `nestedMembers`; the Go suite's). */
export function mappingMembers(): Record<string, [string, 'required' | 'optional']> {
  const out: Record<string, [string, 'required' | 'optional']> = {};
  const presence = (f: Field): 'required' | 'optional' => (f.required ? 'required' : 'optional');
  for (const f of MAPPING_SHAPE) {
    out[f.name] = [f.type.kind, presence(f)];
    for (const g of f.type.shape ?? []) out[`${f.name}.${g.name}`] = [g.type.kind, presence(g)];
  }
  return out;
}
const stepShape = [req('value', tNumber), req('state', tString), req('label', tString)];
/** Thresholds (`shape.go` `thresholdsShape`); the mode by board spec v44 (#422, T28-003). */
const tThresholds = obj([
  req('direction', tString),
  opt('mode', tString),
  req('steps', { kind: 'array', elem: obj(stepShape) }),
]);
const visShape = [
  req('kind', tString),
  opt('thresholds', tThresholds),
  // Board spec v11 (#295): a list legend's placement and value; v41 (#888) the columns and the sort.
  opt(
    'legend',
    obj([
      req('mode', tString),
      opt('placement', tString),
      opt('value', tString),
      opt('columns', { kind: 'array', elem: tString }),
      opt('sort', obj([req('by', tString), req('order', tString)])),
    ]),
  ),
  // Board spec v8 (#290): the unit, an id and an optional suffix.
  opt('unit', obj([req('id', tString), opt('suffix', tString)])),
  // Board spec v10 (#204): the legend name template.
  opt('legendFormat', tString),
  // Board spec v47 (VIZ-153): how many of its series a panel shows.
  opt('shown', tString),
  opt('options', { kind: 'rawObject' }),
  // Board spec v24 (#408, T27 §6): the value axes, left and right.
  opt('axes', obj([opt('left', obj(axisShape())), opt('right', obj(axisShape()))])),
  // Board spec v31 (#421, T28 §6): the field defaults and overrides (`shape.go` `fieldsShape`);
  // which kinds take them is the rules pass's (`checkFields`).
  opt(
    'fields',
    obj([
      opt(
        'defaults',
        obj([
          opt('decimals', tNumber),
          opt('min', tNumber),
          opt('max', tNumber),
          opt('noValue', tString),
          opt('colour', fieldColour()),
          opt('mappings', { kind: 'array', elem: obj(FIELD_MAPPING_SHAPE) }),
        ]),
      ),
      opt('overrides', {
        kind: 'array',
        elem: obj([
          req(
            'match',
            obj([
              req('by', tString),
              opt('name', tString),
              opt('pattern', tString),
              opt('type', tString),
              opt('ref', tString),
            ]),
          ),
          req(
            'set',
            obj([
              opt('unit', obj([req('id', tString), opt('suffix', tString)])),
              opt('decimals', tNumber),
              opt('min', tNumber),
              opt('max', tNumber),
              opt('noValue', tString),
              opt('displayName', tString),
              opt('axisPlacement', tString),
              // Board spec v34 (#565, T28 §6): a line series' own style.
              opt('style', tLineStyle),
              opt('colour', fieldColour()),
              opt('mappings', { kind: 'array', elem: obj(FIELD_MAPPING_SHAPE) }),
              opt('thresholds', tThresholds),
            ]),
          ),
        ]),
      }),
    ]),
  ),
];

/** A colour of its own (board spec v42, `shape.go` `fieldColourShape`). */
function fieldColour() {
  // Whether a mode needs a token is the rule's, so a later mode without one is a newer version's (T11-016).
  return obj([req('mode', tString), opt('token', tString)]);
}

/** One value axis's members (board spec v24, `shape.go` `axisShape`). */
function axisShape(): Field[] {
  return [
    opt(
      'scale',
      obj([req('kind', tString), opt('base', tNumber), opt('linearThreshold', tNumber)]),
    ),
    opt('softMin', tNumber),
    opt('softMax', tNumber),
    opt('min', tNumber),
    opt('max', tNumber),
    opt('label', tString),
    opt('decimals', tNumber),
    opt('placement', tString),
  ];
}

/** The shape of an object key's members (`OPTION_MEMBERS`): each a required string. */
function membersShape(names: readonly string[]): ValueType {
  return obj(names.map((n) => req(n, tString)));
}

type Member = readonly ['string' | 'number' | 'bool' | 'object', 'required' | 'optional'];

/**
 * The shape of an object key (`OPTION_OBJECT_MEMBERS`): typed members, required or not; a member
 * of type `object` is a column's `cell` (`OPTION_CELL_MEMBERS`, the table version).
 */
function typedShape(members: Readonly<Record<string, Member>>): ValueType {
  const typeOf = (type: Member[0]): ValueType =>
    type === 'number'
      ? tNumber
      : type === 'bool'
        ? tBool
        : type === 'object'
          ? typedShape(OPTION_CELL_MEMBERS)
          : tString;
  return obj(
    Object.entries(members).map(([n, [type, presence]]) =>
      (presence === 'required' ? req : opt)(n, typeOf(type)),
    ),
  );
}

let optionValueTypes: Readonly<Record<string, ValueType>> | null = null;

/**
 * The type of each option key (`shape.go` `optionFields`), built at first use: `options.ts` imports
 * `optionValueValid` from here, so nothing of `options.ts` is read while this module loads.
 */
function optionValueType(k: string): ValueType {
  optionValueTypes ??= Object.freeze({
    ...Object.fromEntries(
      Object.entries(OPTION_TYPES).map(([key, t]) => [
        key,
        t === 'bool' ? tBool : t === 'number' ? tNumber : tString,
      ]),
    ),
    zones: { kind: 'array', elem: membersShape(OPTION_MEMBERS.zones) },
    countdown: membersShape(OPTION_MEMBERS.countdown),
    location: typedShape(OPTION_OBJECT_MEMBERS.location),
    size: typedShape(OPTION_OBJECT_MEMBERS.size),
    view: typedShape(OPTION_OBJECT_MEMBERS.view),
    // Board spec v32 (#583, T27-016): a line's tooltip, its mode and sort.
    tooltip: typedShape(OPTION_OBJECT_MEMBERS.tooltip),
    // Board spec v12 (#298): a Logs panel's row labels, an array of label names.
    rowLabels: { kind: 'array', elem: tString },
    // Board spec v18 (#170, T21 §5): a state timeline's value mappings.
    mappings: { kind: 'array', elem: obj(MAPPING_SHAPE) },
    // The table version (#414): lists of strings, column entries and filters.
    reducers: { kind: 'array', elem: tString },
    joinBy: { kind: 'array', elem: tString },
    columns: { kind: 'array', elem: typedShape(OPTION_OBJECT_MEMBERS.columns) },
    filters: { kind: 'array', elem: typedShape(OPTION_OBJECT_MEMBERS.filters) },
    // Board spec v22 (#406): a line's dash, [on, off] CSS px.
    dash: { kind: 'array', elem: tNumber },
  });
  const t = optionValueTypes[k] ?? tString;
  return (OPTION_NULLABLE as readonly string[]).includes(k) ? { ...t, nullable: true } : t;
}

/** A kind's options shape (`shape.go` `optionShape`): its keys, optional and typed. */
function optionShape(kind: PanelVisKind): readonly Field[] {
  const own: Partial<Record<string, Readonly<Record<string, Member>>>> =
    kind === 'table' ? OPTION_KIND_TYPES.table : {};
  return OPTION_KEYS[kind].map((k) => {
    const members = own[k];
    return opt(
      k,
      members === undefined ? optionValueType(k) : { kind: 'array', elem: typedShape(members) },
    );
  });
}

const gridShape = [req('x', tInt), req('y', tInt), req('w', tInt), req('h', tInt)];
/** A query's own settings: rankBy from v28 (#543), dataInterval from v37 (ADR-0092). */
const settingShape = [opt('rankBy', tString), opt('dataInterval', tString)];
const panelShape = [
  req('id', tString),
  req('title', tString),
  // Board spec v40 (VIZ-152): a data panel's and a widget's.
  opt('description', tString),
  req('grid', obj(gridShape)),
  // Optional from board spec v5: the rules pass requires it on a data panel (plan #198 Part 1);
  // rankBy from v28 (#543).
  opt('query', obj([req('lang', tString), req('text', tString), ...settingShape])),
  // Board spec v15 (#204): a multi-query panel's refs; the rules pass requires one of the two.
  opt('queries', {
    kind: 'array',
    elem: obj([
      req('ref', tString),
      req('lang', tString),
      req('text', tString),
      opt('legendFormat', tString),
      ...settingShape,
    ]),
  }),
  // Board spec v37 (ADR-0092).
  opt('minStep', tString),
  req('vis', obj(visShape)),
];
const tPanels: ValueType = { kind: 'array', elem: obj(panelShape) };
const sectionShape = [
  req('id', tString),
  req('title', tString),
  req('collapsed', tBool),
  req('panels', tPanels),
];
const tBoard = obj([
  req('title', tString),
  req('panels', tPanels),
  req('sections', { kind: 'array', elem: obj(sectionShape) }),
  opt('time', obj([req('from', tString), req('to', tString)])),
  // Board spec v13 (#294): the refresh and the time zone the board opens with.
  opt('refresh', tString),
  opt('timeZone', tString),
  // Board spec v4 (plan #215, T24-029): tags.
  opt('tags', { kind: 'array', elem: tString }),
  // Board spec v9 (plan #289 §3.1): variables; which optional keys a kind takes is the rules pass's.
  opt('variables', {
    kind: 'array',
    elem: obj([
      req('name', tString),
      req('label', tString),
      req('kind', tString),
      opt('query', obj([req('lang', tString), req('text', tString)])),
      opt('values', { kind: 'array', elem: tString }),
      opt('multi', tBool),
      opt('includeAll', tBool),
      opt('allValue', tString),
      // Board spec v38 (#888): All as the values the variable lists.
      opt('allMode', tString),
      opt('default', { kind: 'array', elem: tString }),
      opt('sort', tString),
      opt('refresh', tString),
      // Board spec v46 (#888): a text variable whose text is a regular expression.
      opt('pattern', tBool),
    ]),
  }),
]);

/** Collects field errors in document order, at most `MAX_FIELD_ERRORS`. */
class Collector {
  readonly fields: FieldError[] = [];

  add(pointer: string, messageKey: string): void {
    if (this.fields.length < MAX_FIELD_ERRORS) this.fields.push({ pointer, messageKey });
  }
}

/** RFC 6901: `~` → `~0`, `/` → `~1`. */
function escapePointer(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

function isInt32(v: number): boolean {
  return Number.isInteger(v) && v >= -(2 ** 31) && v <= 2 ** 31 - 1;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The shape pass (`shape.go`): exact keys, required keys, no null, types, int32 grid values. */
function checkShape(c: Collector, pointer: string, value: unknown, t: ValueType): void {
  if (value === null) {
    if (t.nullable !== true) c.add(pointer, 'board.json.null');
    return;
  }
  switch (t.kind) {
    case 'string':
      if (typeof value !== 'string') c.add(pointer, 'board.json.type');
      return;
    case 'bool':
      if (typeof value !== 'boolean') c.add(pointer, 'board.json.type');
      return;
    case 'int':
      if (typeof value !== 'number' || !isInt32(value)) c.add(pointer, 'board.json.type');
      return;
    case 'number':
      // The editor's draft can hold NaN (plan #64 Part B §4.6); JSON has no such number.
      if (typeof value !== 'number' || !Number.isFinite(value)) c.add(pointer, 'board.json.type');
      return;
    case 'array': {
      if (!Array.isArray(value)) {
        c.add(pointer, 'board.json.type');
        return;
      }
      const elem = t.elem;
      if (elem === undefined) return;
      value.forEach((v: unknown, i) => {
        checkShape(c, `${pointer}/${String(i)}`, v, elem);
      });
      return;
    }
    case 'rawObject':
      // Checked by the enclosing object (below); a non-object is reported here.
      if (!isRecord(value)) c.add(pointer, 'board.json.type');
      return;
    case 'object': {
      if (!isRecord(value)) {
        c.add(pointer, 'board.json.type');
        return;
      }
      const shape = t.shape ?? [];
      let deferred: { pointer: string; value: Record<string, unknown> } | null = null;
      for (const [key, v] of Object.entries(value)) {
        const p = `${pointer}/${escapePointer(key)}`;
        const f = shape.find((x) => x.name === key);
        if (f === undefined) c.add(p, 'board.json.unknownKey');
        else {
          checkShape(c, p, v, f.type);
          if (f.type.kind === 'rawObject' && isRecord(v)) deferred = { pointer: p, value: v };
        }
      }
      for (const f of shape) {
        if (f.required && !Object.hasOwn(value, f.name)) {
          c.add(`${pointer}/${escapePointer(f.name)}`, 'board.json.required');
        }
      }
      // vis.options: the shape of the sibling kind, only when it is a valid kind (the rules pass
      // reports any other), after this object's own problems.
      const tag = value['kind'];
      if (deferred !== null && typeof tag === 'string' && VIS_KINDS.includes(tag)) {
        checkShape(c, deferred.pointer, deferred.value, obj(optionShape(tag as PanelVisKind)));
      }
    }
  }
}

/** A region's country prefix: ISO 3166-1 alpha-2, upper case (the Go `countryPattern`). */
const COUNTRY = /^[A-Z]{2}$/;
const LOCATION_MODES: readonly string[] = ['auto', 'coords', 'geohash', 'lookup'];

/**
 * Whether a geomap's location is valid (the Go `validLocation`, T24 §5.11): a listed mode with
 * exactly its members — coords `lat` and `lon`, geohash `field`, lookup `field` and `gazetteer`,
 * and `country` only for the region gazetteer — each label key a `FILTER_LABEL`.
 */
function validLocation(l: NonNullable<VisOptions['location']>): boolean {
  const present = Object.keys(l).filter((k) => k !== 'mode');
  const exactly = (...keys: string[]): boolean =>
    present.every((k) => keys.includes(k)) &&
    keys.every((k) => k === 'country' || present.includes(k));
  const label = (v: string | undefined): boolean => v !== undefined && FILTER_LABEL.test(v);
  if (!listed(LOCATION_MODES, l.mode)) return false;
  switch (l.mode as string) {
    case 'auto':
      return present.length === 0;
    case 'coords':
      return exactly('lat', 'lon') && label(l.lat) && label(l.lon);
    case 'geohash':
      return exactly('field') && label(l.field);
    case 'lookup': {
      if (l.gazetteer !== undefined && !listed(OPTION_VALUES.gazetteer, l.gazetteer)) return false;
      const region = l.gazetteer === 'region';
      return (
        exactly('field', 'gazetteer', ...(region ? ['country'] : [])) &&
        label(l.field) &&
        (l.country === undefined || (region && COUNTRY.test(l.country)))
      );
    }
    default:
      return false;
  }
}

/** A C0 or C1 control character (U+0000–001F, U+007F–009F). */
// eslint-disable-next-line no-control-regex -- the Go validBoardQuery rule names exactly these
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Whether `s` is a board list's search text (the Go `validBoardQuery`): at most `MAX_BOARD_QUERY`
 * code points with no control character.
 */
export function isBoardQuery(s: string): boolean {
  return !CONTROL.test(s) && runes(s) <= MAX_BOARD_QUERY;
}

/** Code points, as Go's `utf8.RuneCountInString`. */
function runes(s: string): number {
  return Array.from(s).length;
}

/** Whether `s` is a panel's description (the Go `validDescription`, board spec v40). */
function isDescription(s: string): boolean {
  return s !== '' && !CONTROL.test(s.replace(/[\t\n]/g, '')) && runes(s) <= MAX_DESCRIPTION;
}

/**
 * A valid target (the gauge version, #430, T22 §4.8.2; the Go `validTarget`): |t| ≤ 1e15 and, when
 * min and max are both set and valid (each within 1e15, min < max), min ≤ t ≤ max.
 */
export function validTarget(t: number, min: number | undefined, max: number | undefined): boolean {
  if (Math.abs(t) > MAX_OPTION_ABS) return false;
  if (min === undefined || max === undefined) return true;
  if (Math.abs(min) > MAX_OPTION_ABS || Math.abs(max) > MAX_OPTION_ABS || min >= max) return true;
  return t >= min && t <= max;
}

/** `s` has `lo` to `hi` code points and no U+0000 (the Go `runesIn`). */
function runesIn(s: string, lo: number, hi: number): boolean {
  const n = runes(s);
  return n >= lo && n <= hi && !s.includes('\u0000');
}

/** A table field id: 1 to 256 code points (the Go `fieldID`). */
function fieldId(s: string): boolean {
  return runesIn(s, 1, TABLE_LIMITS.fieldRunes);
}

/** Every element passes `ok`, has no U+0000 and none repeats (the Go `distinct`). */
function distinct(xs: readonly string[], ok: (x: string) => boolean): boolean {
  return xs.every((x, i) => ok(x) && !xs.slice(0, i).includes(x) && !x.includes('\u0000'));
}

const has = (set: readonly string[], v: string | undefined): boolean =>
  v !== undefined && listed(set, v);

type ColumnOption = NonNullable<VisOptions['columns']>[number];
type CellOption = NonNullable<ColumnOption['cell']>;
type FilterOption = NonNullable<VisOptions['filters']>[number];

/** A column entry (the Go `validColumn`): a field id, a whole width 48–800, a valid cell. */
function validColumn(c: ColumnOption): boolean {
  if (!fieldId(c.field)) return false;
  const w = c.width;
  if (
    w !== undefined &&
    (!Number.isInteger(w) || w < TABLE_LIMITS.minWidth || w > TABLE_LIMITS.maxWidth)
  ) {
    return false;
  }
  if (c.align !== undefined && !has(OPTION_VALUES.align, c.align)) return false;
  if (c.footer !== undefined && !has(OPTION_VALUES.footer, c.footer)) return false;
  return c.cell === undefined || validCell(c.cell);
}

/** A cell (the Go `validCell`): a T22-025 type with exactly the members its type takes. */
export function validCell(c: CellOption): boolean {
  const label = c.label === undefined || runesIn(c.label, 1, TABLE_LIMITS.cellLabel);
  const url = c.url !== undefined && runesIn(c.url, 1, TABLE_LIMITS.urlRunes);
  const plain = [
    'auto',
    'colorText',
    'sparkline',
    'json',
    'tags',
    'markdown',
    'image',
    'entity',
    'state',
    'heatmap',
    'delta',
    'pivots',
  ];
  const none = (...xs: unknown[]): boolean => xs.every((x) => x === undefined);
  if (!listed(OPTION_VALUES.cellType, c.type)) return false;
  if (plain.includes(c.type)) return none(c.mode, c.row, c.url, c.label, c.pivot);
  switch (c.type) {
    case 'colorBackground':
      return (
        (c.mode === undefined || has(OPTION_VALUES.backgroundMode, c.mode)) &&
        none(c.url, c.label, c.pivot)
      );
    case 'gauge':
      return (
        (c.mode === undefined || has(OPTION_VALUES.bargaugeMode, c.mode)) &&
        none(c.row, c.url, c.label, c.pivot)
      );
    case 'link':
      return url && label && none(c.mode, c.row, c.pivot);
    case 'action': {
      const pivot = has(OPTION_VALUES.pivot, c.pivot);
      return (
        c.label !== undefined &&
        label &&
        url !== pivot &&
        (c.url === undefined || url) &&
        none(c.mode, c.row)
      );
    }
    default:
      return false;
  }
}

/** A filter (the Go `validFilter`): a field id, a listed operator and exactly its operands. */
export function validFilter(f: FilterOption): boolean {
  const num = (x: number | undefined): boolean => x !== undefined && Math.abs(x) <= MAX_OPTION_ABS;
  const set = [f.text, f.pattern, f.cmp, f.value, f.from, f.to, f.expr].filter(
    (x) => x !== undefined,
  ).length;
  if (!fieldId(f.field) || !listed(OPTION_VALUES.filterOp, f.op)) return false;
  switch (f.op) {
    case 'contains':
      return set === 1 && f.text !== undefined && runesIn(f.text, 0, TABLE_LIMITS.filterRunes);
    case 'regex':
      return (
        set === 1 && f.pattern !== undefined && runesIn(f.pattern, 1, TABLE_LIMITS.patternRunes)
      );
    case 'cmp':
      return set === 2 && has(OPTION_VALUES.cmp, f.cmp) && num(f.value);
    case 'between':
      return set === 2 && num(f.from) && num(f.to);
    case 'expr':
      return set === 1 && f.expr !== undefined && runesIn(f.expr, 1, TABLE_LIMITS.filterRunes);
    default:
      return false;
  }
}

function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** 0 (-0 included), or `MIN_THRESHOLD_ABS <= |v| <= MAX_THRESHOLD_ABS`; v is finite. */
export function inThresholdRange(v: number): boolean {
  const a = Math.abs(v);
  return v === 0 || (a >= MIN_THRESHOLD_ABS && a <= MAX_THRESHOLD_ABS);
}

/** The semantic pass (`validate.go`), on a spec whose shape is clean. */
function checkRules(c: Collector, b: BoardSpec): void {
  const ids = new Set<string>();
  const str = (pointer: string, s: string, rule: (s: string) => string | null): void => {
    if (s.includes('\u0000')) {
      c.add(pointer, 'board.string.nul');
      return;
    }
    const key = rule(s);
    if (key !== null) c.add(pointer, key);
  };
  const maxRunes =
    (key: string) =>
    (s: string): string | null =>
      runes(s) > MAX_TITLE ? key : null;
  const oneOf =
    (set: readonly string[], key: string) =>
    (s: string): string | null =>
      listed(set, s) ? null : key;
  const id = (pointer: string, s: string): void => {
    str(pointer, s, (x) => {
      if (!ID_PATTERN.test(x)) return 'board.id.invalid';
      if (ids.has(x)) return 'board.id.duplicate';
      ids.add(x);
      return null;
    });
  };
  const panels = (pointer: string, list: readonly PanelSpec[]): void => {
    const placed: GridPos[] = [];
    list.forEach((p, i) => {
      const pp = `${pointer}/${String(i)}`;
      id(`${pp}/id`, p.id);
      str(`${pp}/title`, p.title, maxRunes('board.panel.title.tooLong'));
      if (p.description !== undefined) {
        str(`${pp}/description`, p.description, (s) =>
          isDescription(s) ? null : 'board.panel.description.invalid',
        );
      }
      if (!fits(p.grid)) c.add(`${pp}/grid`, 'board.grid.outOfBounds');
      else if (placed.some((g) => overlaps(g, p.grid))) c.add(`${pp}/grid`, 'board.grid.overlap');
      else placed.push(p.grid);
      // Board spec v5 (T24-003): a widget has no query, a data panel needs one; a panel of an
      // invalid kind reports only its kind. `p` is unvalidated JSON here: the union does not hold.
      const q: Omit<RefShape, 'ref'> | undefined = p.query;
      const qs: readonly RefShape[] | undefined = p.queries;
      const widget = isWidgetKind(p.vis.kind);
      if (q !== undefined && widget) c.add(`${pp}/query`, 'board.panel.query.forbidden');
      else if (q === undefined && qs === undefined && VIS_KINDS.includes(p.vis.kind) && !widget) {
        c.add(`${pp}/query`, 'board.panel.query.required');
      } else if (q !== undefined) {
        str(`${pp}/query/lang`, q.lang, oneOf(QUERY_LANGS, 'board.query.lang.invalid'));
        str(`${pp}/query/text`, q.text, queryText);
        settings(`${pp}/query`, q);
      }
      if (qs !== undefined) queries(pp, qs, widget, q !== undefined, p.vis.kind);
      // `minStep` is a data panel's: `p` is unvalidated JSON here too.
      interval(`${pp}/minStep`, p.minStep, widget, 'board.panel.minStep.invalid');
      str(`${pp}/vis/kind`, p.vis.kind, oneOf(VIS_KINDS, 'board.vis.kind.invalid'));
      vis(`${pp}/vis`, p.vis);
    });
  };
  // A data panel's legend (`validate.go` `legend`): the mode, then the placement and the value (board
  // spec v11, #295), the columns and the sort (v41, #888). A table has no value, a list no columns and
  // hidden none of the four (an unknown key).
  const legend = (pointer: string, l: NonNullable<PanelSpec['vis']['legend']>): void => {
    str(`${pointer}/mode`, l.mode, oneOf(LEGEND_MODES, 'board.legend.mode.invalid'));
    const list = l.mode === 'list';
    const table = l.mode === 'table';
    if (l.placement !== undefined) {
      if (list || table) {
        str(
          `${pointer}/placement`,
          l.placement,
          oneOf(LEGEND_PLACEMENTS, 'board.legend.placement.invalid'),
        );
      } else c.add(`${pointer}/placement`, 'board.json.unknownKey');
    }
    if (l.value !== undefined) {
      if (list)
        str(`${pointer}/value`, l.value, oneOf(LEGEND_VALUES, 'board.legend.value.invalid'));
      else c.add(`${pointer}/value`, 'board.json.unknownKey');
    }
    const { columns, sort } = l;
    if (columns !== undefined) {
      if (!table) c.add(`${pointer}/columns`, 'board.json.unknownKey');
      else if (columns.length < 1 || !distinct(columns, (x) => listed(LEGEND_COLUMNS, x)))
        c.add(`${pointer}/columns`, 'board.legend.columns.invalid');
    }
    if (sort !== undefined) {
      const by = listed(LEGEND_SORTS, sort.by);
      if (!list && !table) c.add(`${pointer}/sort`, 'board.json.unknownKey');
      else if (!listed(LEGEND_ORDERS, sort.order) || !by)
        c.add(`${pointer}/sort`, 'board.legend.sort.invalid');
    }
  };
  const queryText = (s: string): string | null =>
    utf8Bytes(s) > MAX_QUERY_BYTES ? 'board.query.text.tooLong' : null;
  // A data interval or a minimum step (`validate.go` `stepInterval`, board spec v37, ADR-0092): a
  // duration from 15 s to 1 d or one variable; `unknown` where the key has no place.
  const interval = (
    pointer: string,
    s: string | undefined,
    unknown: boolean,
    invalid: string,
  ): void => {
    if (s === undefined) return;
    if (unknown) c.add(pointer, 'board.json.unknownKey');
    else str(pointer, s, (x) => (isInterval(x) ? null : invalid));
  };
  // A query's own settings, after its text: its stable top-k statistic (`rankBy`, board spec v28,
  // #543), one of RANK_STATS on a PromQL query only, and its data interval, none on an expression.
  const settings = (pointer: string, q: Omit<RefShape, 'ref'>): void => {
    if (q.rankBy !== undefined) {
      str(`${pointer}/rankBy`, q.rankBy, (s) =>
        !listed(RANK_STATS, s)
          ? 'board.query.rankBy.invalid'
          : q.lang !== 'promql'
            ? 'board.query.rankBy.lang'
            : null,
      );
    }
    interval(
      `${pointer}/dataInterval`,
      q.dataInterval,
      q.lang === 'expression',
      'board.query.dataInterval.invalid',
    );
  };
  // A multi-query panel's refs (`validate.go` `queries`, board spec v15, #204), after query: none
  // on a widget, not beside query (each only that); 2 to 4, none on logs; per ref its ref, language
  // (one data language), text and legend name; then at least one data ref.
  const queries = (
    pp: string,
    qs: readonly RefShape[],
    widget: boolean,
    single: boolean,
    kind: string,
  ): void => {
    const qp = `${pp}/queries`;
    if (widget) {
      c.add(qp, 'board.panel.query.forbidden');
      return;
    }
    if (single) {
      c.add(qp, 'board.panel.queries.conflict');
      return;
    }
    if (qs.length < MIN_PANEL_QUERIES || qs.length > MAX_PANEL_QUERIES) {
      c.add(qp, 'board.queries.count');
    }
    if (kind === 'logs') c.add(qp, 'board.queries.kind');
    const seen: string[] = [];
    let first: string | null = null;
    qs.forEach((x, i) => {
      const ip = `${qp}/${String(i)}`;
      str(`${ip}/ref`, x.ref, (s) => {
        if (!listed(QUERY_REFS, s)) return 'board.queries.ref.invalid';
        if (seen.includes(s)) return 'board.queries.ref.duplicate';
        seen.push(s);
        return null;
      });
      str(`${ip}/lang`, x.lang, (s) => {
        if (!listed(REF_LANGS, s)) return 'board.query.lang.invalid';
        if (s === 'expression') return null;
        if (first === null) {
          first = s;
          return null;
        }
        return s === first ? null : 'board.queries.lang.mixed';
      });
      str(`${ip}/text`, x.text, queryText);
      if (x.legendFormat !== undefined) {
        str(`${ip}/legendFormat`, x.legendFormat, (s) =>
          isLegendFormat(s) ? null : 'board.legendFormat.invalid',
        );
      }
      settings(ip, x);
    });
    if (qs.length > 0 && qs.every((x) => x.lang === 'expression')) {
      c.add(qp, 'board.queries.expression.only');
    }
  };
  // Thresholds of a panel or of one of its fields (`validate.go` `thresholds`): direction, mode, then every step, even
  // past 8. Only `PERCENT_KINDS` take a mode; there a step is a percent, 0 to 100.
  const thresholds = (tp: string, kind: PanelVisKind, th: Thresholds): void => {
    str(`${tp}/direction`, th.direction, oneOf(DIRECTIONS, 'board.thresholds.direction.invalid'));
    const takes = PERCENT_KINDS.includes(kind);
    if (th.mode !== undefined) {
      if (takes) str(`${tp}/mode`, th.mode, oneOf(MODES, 'board.thresholds.mode.invalid'));
      else c.add(`${tp}/mode`, 'board.json.unknownKey');
    }
    if (th.steps.length === 0 || th.steps.length > MAX_THRESHOLD_STEPS) {
      c.add(`${tp}/steps`, 'board.thresholds.steps.count');
    }
    const percent = takes && th.mode === 'percent';
    th.steps.forEach((s, k) => {
      const sp = `${tp}/steps/${String(k)}`;
      if (percent && !(s.value >= 0 && s.value <= 100))
        c.add(`${sp}/value`, 'board.thresholds.value.invalid');
      else if (!inThresholdRange(s.value)) c.add(`${sp}/value`, 'board.thresholds.value.range');
      else if (th.steps.slice(0, k).some((e) => e.value === s.value)) {
        c.add(`${sp}/value`, 'board.thresholds.value.duplicate');
      }
      str(`${sp}/state`, s.state, oneOf(STEP_STATES, 'board.thresholds.state.invalid'));
      str(`${sp}/label`, s.label, maxRunes('board.thresholds.label.tooLong'));
    });
  };
  // Thresholds and legend (`validate.go` `vis`), after vis.kind.
  // A widget has neither: each is an unknown key (the shape pass cannot know a later kind).
  const vis = (pointer: string, v: PanelSpec['vis']): void => {
    const widget = isWidgetKind(v.kind);
    // A state timeline's states come from its mappings, and a histogram's value axis holds bins:
    // neither has thresholds (T21 §5).
    const noThresholds = widget || v.kind === 'stateTimeline' || v.kind === 'histogram';
    if (v.thresholds !== undefined && noThresholds)
      c.add(`${pointer}/thresholds`, 'board.json.unknownKey');
    if (v.legend !== undefined && widget) c.add(`${pointer}/legend`, 'board.json.unknownKey');
    if (v.thresholds !== undefined && !noThresholds)
      thresholds(`${pointer}/thresholds`, v.kind, v.thresholds);
    if (v.legend !== undefined && !widget) legend(`${pointer}/legend`, v.legend);
    if (v.unit !== undefined) unit(`${pointer}/unit`, v.unit, widget);
    // The legend name template (`validate.go` `legendFormat`, #204), after the unit: a widget has
    // none; 1 to 256 code points.
    if (v.legendFormat !== undefined) {
      if (widget) c.add(`${pointer}/legendFormat`, 'board.json.unknownKey');
      else {
        str(`${pointer}/legendFormat`, v.legendFormat, (s) =>
          isLegendFormat(s) ? null : 'board.legendFormat.invalid',
        );
      }
    }
    if (v.shown !== undefined) {
      if (widget) c.add(`${pointer}/shown`, 'board.json.unknownKey');
      else
        str(`${pointer}/shown`, v.shown, (s) =>
          s !== 'all' && SHOWN.some((x) => x === s) ? null : 'board.shown.invalid',
        );
    }
    if (v.options !== undefined && VIS_KINDS.includes(v.kind)) {
      options(`${pointer}/options`, v.kind, v.options);
      if (v.kind === 'geomap') {
        geomapOptions(`${pointer}/options`, v.options, (v.thresholds?.steps.length ?? 0) > 0);
      }
      if (v.kind === 'histogram') histogramRules(`${pointer}/options`, v.options);
      if (v.kind === 'barchart') barchartRules(`${pointer}/options`, v.options);
    }
    if (v.axes !== undefined) axes(`${pointer}/axes`, v.kind, v.axes);
    // The field configuration (board spec v31, #421; `fields.go` `fieldConfig`), after the axes.
    checkFields(
      {
        add: (p, k) => {
          c.add(p, k);
        },
        str,
        unit: (p, u, dates) => {
          unit(p, u, false, dates ? COLUMN_UNIT_IDS : UNIT_IDS);
        },
        style: lineStyleRules,
        thresholds: (p, t) => {
          thresholds(p, v.kind, t);
        },
      },
      `${pointer}/fields`,
      v,
    );
  };
  // The value axes (board spec v24, the axes version, #408, T27 §6; `validate.go` `axes`): line and
  // bars take both, a heatmap its left axis's scale only, any other kind none.
  const axes = (pointer: string, kind: PanelVisKind, a: PanelAxes): void => {
    if (kind !== 'line' && kind !== 'bars' && kind !== 'heatmap') {
      c.add(pointer, 'board.json.unknownKey');
      return;
    }
    for (const side of ['left', 'right'] as const) {
      const x = a[side];
      if (x === undefined) continue;
      const sp = `${pointer}/${side}`;
      if (kind === 'heatmap') {
        if (side === 'right') {
          c.add(sp, 'board.json.unknownKey');
          continue;
        }
        for (const k of AXIS_MEMBERS) {
          if (k !== 'scale' && x[k] !== undefined) c.add(`${sp}/${k}`, 'board.json.unknownKey');
        }
      }
      axis(sp, x);
    }
  };
  const axis = (pointer: string, x: PanelAxis): void => {
    const s = x.scale;
    const log = s?.kind === 'log';
    if (s !== undefined && !axisScaleValid(s))
      c.add(`${pointer}/scale`, 'board.axes.scale.invalid');
    const limit = (k: 'softMin' | 'softMax' | 'min' | 'max'): boolean => {
      const v = x[k];
      if (v === undefined) return true;
      const ok = Number.isFinite(v) && Math.abs(v) <= AXIS_LIMIT && (!log || v > 0);
      return ok;
    };
    const bad = (k: 'softMin' | 'softMax' | 'min' | 'max'): void => {
      c.add(`${pointer}/${k}`, `board.axes.${k}.invalid`);
    };
    if (!limit('softMin')) bad('softMin');
    if (!limit('softMax')) bad('softMax');
    else if (x.softMin !== undefined && x.softMax !== undefined && limit('softMin')) {
      if (!(x.softMin < x.softMax)) bad('softMax');
    }
    if (!limit('min')) bad('min');
    if (!limit('max')) bad('max');
    else if (x.min !== undefined && x.max !== undefined && limit('min')) {
      if (!(x.min < x.max)) bad('max');
    }
    if (x.label !== undefined) {
      str(`${pointer}/label`, x.label, (l) =>
        runes(l) > AXIS_LABEL_MAX ? 'board.axes.label.invalid' : null,
      );
    }
    const d = x.decimals;
    if (d !== undefined && !(Number.isInteger(d) && d >= 0 && d <= 10)) {
      c.add(`${pointer}/decimals`, 'board.axes.decimals.invalid');
    }
    if (x.placement !== undefined) {
      str(
        `${pointer}/placement`,
        x.placement,
        oneOf(AXIS_PLACEMENTS, 'board.axes.placement.invalid'),
      );
    }
  };
  // The unit (`validate.go` `unit`, #290 §3.1), after the legend: a widget has none; the id is
  // one of `ids` (a table's column takes dates too, v36); a suffix with custom only, of 1 to 16 code points, no White_Space or Cc.
  const unit = (
    pointer: string,
    u: NonNullable<PanelSpec['vis']['unit']>,
    widget: boolean,
    ids: readonly string[] = UNIT_IDS,
  ): void => {
    if (widget) {
      c.add(pointer, 'board.json.unknownKey');
      return;
    }
    str(`${pointer}/id`, u.id, oneOf(ids, 'board.unit.id.invalid'));
    const bad = 'board.unit.suffix.invalid';
    if (u.id === 'custom' && u.suffix === undefined) c.add(pointer, bad);
    else if (u.id !== 'custom' && u.suffix !== undefined) c.add(`${pointer}/suffix`, bad);
    else if (u.suffix !== undefined) {
      str(`${pointer}/suffix`, u.suffix, (s) => (isUnitSuffix(s) ? null : bad));
    }
  };
  // The option values (`validate.go` `options`, plan #173 Part 1 §3.4): each present key in
  // OPTION_ORDER; min ≥ max is reported at max, only when min is valid.
  const options = (pointer: string, kind: PanelVisKind, o: VisOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const enumOf = (k: string, s: string | undefined, set: readonly string[]): void => {
      if (s !== undefined) str(`${pointer}/${k}`, s, oneOf(set, invalid(k)));
    };
    const bound = (x: number): boolean => Math.abs(x) <= MAX_OPTION_ABS;
    enumOf('reducer', o.reducer, OPTION_VALUES.reducer);
    enumOf('baselineOffset', o.baselineOffset, OPTION_VALUES.baselineOffset);
    if (o.categoryBy !== undefined) {
      str(`${pointer}/categoryBy`, o.categoryBy, (s) =>
        s !== '' && !FILTER_LABEL.test(s) ? invalid('categoryBy') : null,
      );
    }
    const sort = o.sort;
    if (kind === 'table') {
      if (Array.isArray(sort)) tableSort(`${pointer}/sort`, sort);
    } else if (!Array.isArray(sort)) {
      enumOf(
        'sort',
        sort,
        kind === 'boardList'
          ? OPTION_VALUES.boardListSort
          : kind === 'bargauge'
            ? OPTION_VALUES.bargaugeSort
            : OPTION_VALUES.sort,
      );
    }
    enumOf(
      'orientation',
      o.orientation,
      kind === 'stat' ? OPTION_VALUES.statOrientation : OPTION_VALUES.orientation,
    );
    const minValid = o.min !== undefined && bound(o.min);
    if (o.min !== undefined && !minValid) c.add(`${pointer}/min`, invalid('min'));
    if (o.max !== undefined && (!bound(o.max) || (minValid && (o.min ?? 0) >= o.max))) {
      c.add(`${pointer}/max`, invalid('max'));
    }
    enumOf(
      'labels',
      o.labels,
      kind === 'geomap'
        ? OPTION_VALUES.geomapLabels
        : kind === 'table'
          ? OPTION_VALUES.tableLabels
          : OPTION_VALUES.labels,
    );
    enumOf('layout', o.layout, OPTION_VALUES.layout);
    enumOf('colourMode', o.colourMode, OPTION_VALUES.colourMode);
    if (o.textMode !== undefined) {
      const grid = o.layout === 'grid';
      str(`${pointer}/textMode`, o.textMode, (s) =>
        !listed(OPTION_VALUES.textMode, s) || (grid && s === 'value') ? invalid('textMode') : null,
      );
    }
    enumOf('graphMode', o.graphMode, OPTION_VALUES.graphMode);
    widgetOptions(pointer, kind, o);
    if (kind === 'boardList') boardListOptions(pointer, o);
    // A Logs panel's display (`validate.go` `options`, board spec v12, #298): 1 to 8 unique label
    // names, any problem reported once at the list.
    enumOf('order', o.order, OPTION_VALUES.order);
    const rl = o.rowLabels;
    if (rl !== undefined) {
      const ok =
        rl.length >= 1 &&
        rl.length <= MAX_ROW_LABELS &&
        rl.every((n, i) => FILTER_LABEL.test(n) && !rl.slice(0, i).includes(n));
      if (!ok) c.add(`${pointer}/rowLabels`, invalid('rowLabels'));
    }
    enumOf('level', o.level, OPTION_VALUES.level);
    // A stat's query type (board spec v14, #292).
    enumOf('queryType', o.queryType, OPTION_VALUES.queryType);
    // A Logs panel's dedupe (board spec v17, #372).
    enumOf('dedupe', o.dedupe, OPTION_VALUES.dedupe);
    // A Logs panel's patterns baseline (board spec v33, #376).
    enumOf('patternBaseline', o.patternBaseline, OPTION_VALUES.patternBaseline);
    stateOptions(pointer, o);
    lineStyleRules(pointer, o);
    // What colours a line (board spec v27, the colour-by version, #484, T30-001).
    enumOf('colourBy', o.colourBy, OPTION_VALUES.colourBy);
    // A line's tooltip (board spec v32, the tooltip version, #583, T27-016): at least one member,
    // each of its set.
    const tip = o.tooltip;
    if (tip !== undefined) {
      if (tip.mode === undefined && tip.sort === undefined) {
        c.add(`${pointer}/tooltip`, invalid('tooltip'));
      }
      const tipOf = (m: 'mode' | 'sort', s: string | undefined, set: readonly string[]): void => {
        if (s !== undefined) str(`${pointer}/tooltip/${m}`, s, oneOf(set, invalid('tooltip')));
      };
      tipOf('mode', tip.mode, OPTION_VALUES.tooltipMode);
      tipOf('sort', tip.sort, OPTION_VALUES.tooltipSort);
    }
    // The table's own keys (the table version, #414), in OPTION_ORDER.
    if (kind === 'table') tableOptions(pointer, o);
    // A bullet's target (the gauge version, #430), after the table's keys in OPTION_ORDER; bands
    // has no rule.
    if (o.target !== undefined && !validTarget(o.target, o.min, o.max)) {
      c.add(`${pointer}/target`, invalid('target'));
    }
    // A pie's style (board spec v35, T22 §6.5.3), last in OPTION_ORDER.
    enumOf('pieStyle', o.pieStyle, OPTION_VALUES.pieStyle);
  };
  // A table's sort (`validate.go` `tableSort`): 1 to 3 keys of a field id and asc or desc, any
  // problem reported once at the list.
  const tableSort = (pointer: string, keys: readonly { field: string; dir: string }[]): void => {
    const ok =
      keys.length >= 1 &&
      keys.length <= TABLE_LIMITS.sorts &&
      keys.every((k) => fieldId(k.field) && listed(OPTION_VALUES.sortDir, k.dir));
    if (!ok) c.add(pointer, 'board.options.sort.invalid');
  };
  // A line's style in OPTION_ORDER (`validate.go` `lineStyleRules`): a panel's vis.options, or one
  // series' own (an override's set.style, board spec v34, #565).
  const lineStyleRules = (pointer: string, o: LineStyleOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const enumOf = (k: string, s: string | undefined, set: readonly string[]): void => {
      if (s !== undefined) str(`${pointer}/${k}`, s, oneOf(set, invalid(k)));
    };
    // A line's fill and stacking (board spec v20, the style version, #405, T27 §6): an integer
    // opacity 0–100; a gradient only with it; the stack mode and its group.
    const fo = o.fillOpacity;
    if (fo !== undefined && !(Number.isInteger(fo) && fo >= 0 && fo <= 100)) {
      c.add(`${pointer}/fillOpacity`, invalid('fillOpacity'));
    }
    if (o.gradientMode !== undefined) {
      str(`${pointer}/gradientMode`, o.gradientMode, (s) =>
        !listed(OPTION_VALUES.gradientMode, s) || fo === undefined ? invalid('gradientMode') : null,
      );
    }
    enumOf('stack', o.stack, OPTION_VALUES.stack);
    if (o.stackGroup !== undefined) {
      str(`${pointer}/stackGroup`, o.stackGroup, (s) =>
        STACK_GROUP.test(s) ? null : invalid('stackGroup'),
      );
    }
    // A line's draw style (board spec v22, the draw-style version, #406, T27 §6): a width 0–10 in
    // 0.5 steps; the dash, two integers 1–64, only with the dash line style; a point size 1–40;
    // a bar width 0.1–1.
    enumOf('drawStyle', o.drawStyle, OPTION_VALUES.drawStyle);
    const lw = o.lineWidth;
    if (lw !== undefined && !(lw >= 0 && lw <= 10 && Number.isInteger(lw * 2))) {
      c.add(`${pointer}/lineWidth`, invalid('lineWidth'));
    }
    enumOf('lineStyle', o.lineStyle, OPTION_VALUES.lineStyle);
    const d = o.dash;
    if (
      d !== undefined &&
      (o.lineStyle !== 'dash' ||
        d.length !== 2 ||
        !d.every((x) => Number.isInteger(x) && x >= 1 && x <= 64))
    ) {
      c.add(`${pointer}/dash`, invalid('dash'));
    }
    enumOf('showPoints', o.showPoints, OPTION_VALUES.showPoints);
    const ps = o.pointSize;
    if (ps !== undefined && !(Number.isInteger(ps) && ps >= 1 && ps <= 40)) {
      c.add(`${pointer}/pointSize`, invalid('pointSize'));
    }
    enumOf('transform', o.transform, OPTION_VALUES.transform);
    const bw = o.barWidth;
    if (bw !== undefined && !(bw >= 0.1 && bw <= 1)) {
      c.add(`${pointer}/barWidth`, invalid('barWidth'));
    }
    enumOf('barAlignment', o.barAlignment, OPTION_VALUES.barAlignment);
    // A line's interpolation and missing data (board spec v23, the interpolation version, #407,
    // T27 §6): the connect span, an integer ms ≥ 1, only with connect; the break-above, an integer
    // ms ≥ 1.
    enumOf('lineInterpolation', o.lineInterpolation, OPTION_VALUES.lineInterpolation);
    enumOf('nulls', o.nulls, OPTION_VALUES.nulls);
    const cb = o.connectBelowMs;
    if (cb !== undefined && (o.nulls !== 'connect' || !(Number.isInteger(cb) && cb >= 1))) {
      c.add(`${pointer}/connectBelowMs`, invalid('connectBelowMs'));
    }
    const ga = o.gapAboveMs;
    if (ga !== undefined && !(Number.isInteger(ga) && ga >= 1)) {
      c.add(`${pointer}/gapAboveMs`, invalid('gapAboveMs'));
    }
  };
  // A table's own keys (`validate.go` `tableOptions`): see there.
  const tableOptions = (pointer: string, o: VisOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const enumOf = (k: string, s: string | undefined, set: readonly string[]): void => {
      if (s !== undefined) str(`${pointer}/${k}`, s, oneOf(set, invalid(k)));
    };
    const g = o.groupBy;
    if (g !== undefined && g !== null) {
      str(`${pointer}/groupBy`, g, (s) => (fieldId(s) ? null : invalid('groupBy')));
    }
    enumOf('rows', o.rows, OPTION_VALUES.rows);
    const rd = o.reducers;
    if (
      rd !== undefined &&
      (rd.length < 1 ||
        rd.length > TABLE_LIMITS.reducers ||
        !distinct(rd, (x) => listed(OPTION_VALUES.reducer, x)))
    ) {
      c.add(`${pointer}/reducers`, invalid('reducers'));
    }
    const jb = o.joinBy;
    if (
      jb !== undefined &&
      (jb.length < 1 ||
        jb.length > TABLE_LIMITS.joinBy ||
        !distinct(jb, (x) => FILTER_LABEL.test(x)))
    ) {
      c.add(`${pointer}/joinBy`, invalid('joinBy'));
    }
    const cols = o.columns;
    if (cols !== undefined) {
      if (cols.length > TABLE_LIMITS.columns) c.add(`${pointer}/columns`, invalid('columns'));
      else {
        const seen = new Set<string>();
        cols.forEach((col, i) => {
          if (!validColumn(col) || seen.has(col.field)) {
            c.add(`${pointer}/columns/${String(i)}`, invalid('columns'));
          }
          seen.add(col.field);
        });
      }
    }
    const fs = o.filters;
    if (fs !== undefined) {
      if (fs.length > TABLE_LIMITS.filters) c.add(`${pointer}/filters`, invalid('filters'));
      else {
        fs.forEach((f, i) => {
          if (!validFilter(f)) c.add(`${pointer}/filters/${String(i)}`, invalid('filters'));
        });
      }
    }
    enumOf('footerScope', o.footerScope, OPTION_VALUES.footerScope);
    const fz = o.frozen;
    if (fz !== undefined && (!Number.isInteger(fz) || fz < 0 || fz > TABLE_LIMITS.frozen)) {
      c.add(`${pointer}/frozen`, invalid('frozen'));
    }
  };
  // A state timeline's options (`validate.go` `stateOptions`, board spec v18, #170, T21 §5): at
  // most 32 mappings, each checked by `mappingIssue` at the member at fault; showValues; rowHeight
  // 0.5 to 1; perPage a whole number 1 to 100.
  const stateOptions = (pointer: string, o: VisOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const m = o.mappings;
    if (m !== undefined) {
      if (m.length > MAX_MAPPINGS) c.add(`${pointer}/mappings`, invalid('mappings'));
      else {
        m.forEach((x, i) => {
          const at = mappingIssue(x);
          if (at !== null) c.add(`${pointer}/mappings/${String(i)}/${at}`, invalid('mappings'));
        });
      }
    }
    if (o.showValues !== undefined) {
      str(
        `${pointer}/showValues`,
        o.showValues,
        oneOf(OPTION_VALUES.showValues, invalid('showValues')),
      );
    }
    const rh = o.rowHeight;
    if (rh !== undefined && !(rh >= ROW_HEIGHT_MIN && rh <= ROW_HEIGHT_MAX)) {
      c.add(`${pointer}/rowHeight`, invalid('rowHeight'));
    }
    const pp = o.perPage;
    if (pp !== undefined && !(Number.isInteger(pp) && pp >= 1 && pp <= PER_PAGE_MAX)) {
      c.add(`${pointer}/perPage`, invalid('perPage'));
    }
  };
  // The text and clock options (`validate.go` `widgetOptions`, board spec v5): zone existence is
  // the server's only; mode takes the kind's values (text, or the board list's by v6).
  const widgetOptions = (pointer: string, kind: PanelVisKind, o: VisOptions): void => {
    const key = (rule: string): string => `board.options.${rule}`;
    const modes =
      kind === 'boardList'
        ? OPTION_VALUES.boardListMode
        : kind === 'bargauge'
          ? OPTION_VALUES.bargaugeMode
          : kind === 'logs'
            ? OPTION_VALUES.logMode
            : OPTION_VALUES.mode;
    if (o.mode !== undefined) str(`${pointer}/mode`, o.mode, oneOf(modes, key('mode.invalid')));
    if (o.content !== undefined) {
      str(`${pointer}/content`, o.content, (s) =>
        utf8Bytes(s) > MAX_CONTENT_BYTES ? key('content.tooLong') : null,
      );
    }
    if (o.language !== undefined) {
      const code = o.mode === 'code';
      str(`${pointer}/language`, o.language, (s) =>
        listed(OPTION_VALUES.language, s) && code ? null : key('language.invalid'),
      );
    }
    if (o.zones !== undefined) zones(`${pointer}/zones`, o.zones);
    if (o.hourCycle !== undefined) {
      str(
        `${pointer}/hourCycle`,
        o.hourCycle,
        oneOf(OPTION_VALUES.hourCycle, key('hourCycle.invalid')),
      );
    }
    const cd = o.countdown;
    if (cd !== undefined) {
      const invalid = key('countdown.invalid');
      str(`${pointer}/countdown/to`, cd.to, (s) => (isRfc3339Offset(s) ? null : invalid));
      str(`${pointer}/countdown/label`, cd.label, (s) =>
        runes(s) < 1 || runes(s) > MAX_WIDGET_LABEL ? invalid : null,
      );
      str(`${pointer}/countdown/after`, cd.after, oneOf(OPTION_VALUES.after, invalid));
    }
  };
  // A board list's query, tag and limit (`validate.go` `boardListOptions`, board spec v6): the mode
  // is starred when absent; an invalid mode skips the mode rules.
  const boardListOptions = (pointer: string, o: VisOptions): void => {
    const m: string = o.mode ?? 'starred';
    const modeValid = (OPTION_VALUES.boardListMode as readonly string[]).includes(m);
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    if (o.query !== undefined) {
      str(`${pointer}/query`, o.query, (s) =>
        !isBoardQuery(s) || (modeValid && m !== 'search') ? invalid('query') : null,
      );
    }
    if (o.tag !== undefined) {
      str(`${pointer}/tag`, o.tag, (s) =>
        !TAG_PATTERN.test(s) || (modeValid && m !== 'tag') ? invalid('tag') : null,
      );
    } else if (modeValid && m === 'tag') c.add(`${pointer}/tag`, invalid('tag'));
    const n = o.limit;
    if (n !== undefined && (!Number.isInteger(n) || n < BOARD_LIMIT.min || n > BOARD_LIMIT.max)) {
      c.add(`${pointer}/limit`, invalid('limit'));
    }
  };
  // A geomap's own keys (`validate.go` `geomapOptions`, board spec v7), in OPTION_ORDER after the
  // shared ones: each an error at its key (`location`, `size` and `view` as a whole).
  const geomapOptions = (pointer: string, o: VisOptions, steps: boolean): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const has = (set: readonly string[], v: unknown): boolean =>
      typeof v === 'string' && listed(set, v);
    if (o.location !== undefined && !validLocation(o.location)) {
      c.add(`${pointer}/location`, invalid('location'));
    }
    const s = o.size;
    if (s !== undefined) {
      const min = s.min ?? GEO_SIZE.defaultMin;
      const max = s.max ?? GEO_SIZE.defaultMax;
      const by = s.by === undefined || has(OPTION_VALUES.sizeBy, s.by);
      if (!by || min < GEO_SIZE.min || min > max || max > GEO_SIZE.max) {
        c.add(`${pointer}/size`, invalid('size'));
      }
    }
    if (o.colour !== undefined) {
      str(`${pointer}/colour`, o.colour, (x) =>
        has(OPTION_VALUES.colour, x) && (x !== 'state' || steps) ? null : invalid('colour'),
      );
    }
    if (o.groupBy !== undefined && o.groupBy !== null) {
      str(`${pointer}/groupBy`, o.groupBy, (x) =>
        FILTER_LABEL.test(x) ? null : invalid('groupBy'),
      );
    }
    if (o.symbol !== undefined) {
      str(`${pointer}/symbol`, o.symbol, oneOf(OPTION_VALUES.symbol, invalid('symbol')));
    }
    const v = o.view;
    if (v !== undefined && v !== null) {
      const ok =
        Math.abs(v.lat) <= GEO_VIEW.maxLat &&
        v.lon >= GEO_VIEW.minLon &&
        v.lon < GEO_VIEW.lonEnd &&
        v.zoom >= 0 &&
        v.zoom <= GEO_VIEW.maxZoom;
      if (!ok) c.add(`${pointer}/view`, invalid('view'));
    }
  };
  // A histogram's keys (`validate.go` `histogramOptions`, board spec v21, #208, T21 §5): binMode,
  // binCount a whole number 1 to 200 only with count, binWidth 0 < w ≤ 1e15 required with width and
  // never with another mode or a log scale, scale, groupBy '' or a label key, groupMode and
  // cumulative; each an error at its key.
  const histogramRules = (pointer: string, o: VisOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const enumOf = (k: string, s: string | undefined, set: readonly string[]): void => {
      if (s !== undefined) str(`${pointer}/${k}`, s, oneOf(set, invalid(k)));
    };
    enumOf('binMode', o.binMode, OPTION_VALUES.binMode);
    const mode: string = o.binMode ?? 'auto';
    const n = o.binCount;
    if (
      n !== undefined &&
      (mode !== 'count' || !Number.isInteger(n) || n < 1 || n > HIST_BINS.maxCount)
    ) {
      c.add(`${pointer}/binCount`, invalid('binCount'));
    }
    const w = o.binWidth;
    const log = o.scale === 'log';
    if (w === undefined) {
      if (mode === 'width') c.add(`${pointer}/binWidth`, invalid('binWidth'));
    } else if (mode !== 'width' || log || !(w > 0 && w <= HIST_BINS.maxWidth)) {
      c.add(`${pointer}/binWidth`, invalid('binWidth'));
    }
    enumOf('scale', o.scale, OPTION_VALUES.scale);
    if (o.groupBy !== undefined && o.groupBy !== null && o.groupBy !== '') {
      str(`${pointer}/groupBy`, o.groupBy, (x) =>
        FILTER_LABEL.test(x) ? null : invalid('groupBy'),
      );
    }
    enumOf('groupMode', o.groupMode, OPTION_VALUES.groupMode);
    enumOf('cumulative', o.cumulative, OPTION_VALUES.cumulative);
  };
  // A bar chart's groups (`validate.go` `barchartOptions`, board spec v30, the grouped-bars
  // version, #434, T22 §4.9.2): groupBy null or a label key other than a non-empty categoryBy;
  // groupMode listed and only with groupBy; each an error at its key.
  const barchartRules = (pointer: string, o: VisOptions): void => {
    const invalid = (k: string): string => `board.options.${k}.invalid`;
    const g = o.groupBy;
    const cb = o.categoryBy;
    if (g !== undefined && g !== null) {
      str(`${pointer}/groupBy`, g, (x) =>
        !FILTER_LABEL.test(x) || (cb !== undefined && cb !== '' && x === cb)
          ? invalid('groupBy')
          : null,
      );
    }
    if (o.groupMode !== undefined) {
      str(`${pointer}/groupMode`, o.groupMode, (x) =>
        !listed(OPTION_VALUES.barGroupMode, x) || g === undefined || g === null
          ? invalid('groupMode')
          : null,
      );
    }
  };
  // A clock's zones (`validate.go` `zones`): 1 to 12 at the list, then each tz and label.
  const zones = (pointer: string, list: readonly ClockZone[]): void => {
    const invalid = 'board.options.zones.invalid';
    if (list.length < 1 || list.length > MAX_ZONES) c.add(pointer, invalid);
    list.forEach((z, i) => {
      const zp = `${pointer}/${String(i)}`;
      str(`${zp}/tz`, z.tz, (s) => {
        if (s !== '' && (utf8Bytes(s) > MAX_ZONE_NAME_BYTES || !TZ_NAME.test(s) || s === 'Local')) {
          return invalid;
        }
        if (list.slice(0, i).some((e) => e.tz === s)) return 'board.options.zones.duplicate';
        return null;
      });
      str(`${zp}/label`, z.label, (s) => (runes(s) > MAX_WIDGET_LABEL ? invalid : null));
    });
  };

  str('/title', b.title, (s) =>
    BLANK.test(s) ? 'board.title.required' : maxRunes('board.title.tooLong')(s),
  );
  if (b.time !== undefined) {
    const valid = (s: string): string | null =>
      TIME_PATTERN.test(s) ? null : 'board.time.invalid';
    str('/time/from', b.time.from, valid);
    str('/time/to', b.time.to, valid);
  }
  // The refresh and zone the board opens with (`validate.go`, board spec v13, #294): whether the
  // zone exists is the server's only, on writes.
  if (b.refresh !== undefined) {
    str('/refresh', b.refresh, oneOf(REFRESH_INTERVALS, 'board.refresh.invalid'));
  }
  if (b.timeZone !== undefined) {
    str('/timeZone', b.timeZone, (s) =>
      s === BROWSER_ZONE ||
      (s !== '' && utf8Bytes(s) <= MAX_ZONE_NAME_BYTES && TZ_NAME.test(s) && s !== 'Local')
        ? null
        : 'board.timeZone.invalid',
    );
  }
  // Tags (`validate.go` `tags`): more than 16 at /tags, then each item, unique in order.
  const tags = b.tags ?? [];
  if (tags.length > MAX_BOARD_TAGS) c.add('/tags', 'board.tags.invalid');
  tags.forEach((tag, i) => {
    str(`/tags/${String(i)}`, tag, (s) => {
      if (!TAG_PATTERN.test(s)) return 'board.tags.invalid';
      if (tags.slice(0, i).includes(s)) return 'board.tags.duplicate';
      return null;
    });
  });
  checkVariables(
    (pointer, key) => {
      c.add(pointer, key);
    },
    str,
    b.variables ?? [],
  );
  const total = b.panels.length + b.sections.reduce((n, s) => n + s.panels.length, 0);
  if (total > MAX_PANELS) c.add('/panels', 'board.panels.tooMany');
  panels('/panels', b.panels);
  if (b.sections.length > MAX_SECTIONS) c.add('/sections', 'board.sections.tooMany');
  b.sections.forEach((s, j) => {
    const p = `/sections/${String(j)}`;
    id(`${p}/id`, s.id);
    str(`${p}/title`, s.title, maxRunes('board.section.title.tooLong'));
    panels(`${p}/panels`, s.panels);
  });
}

/**
 * The problems of a parsed spec, in the server's order and pointer format, at most 50 (empty when
 * the spec is valid). The semantic rules run only when the shape is clean, as on the server.
 */
export function checkBoardSpec(value: unknown): FieldError[] {
  const c = new Collector();
  checkShape(c, '', value, tBoard);
  if (c.fields.length === 0) checkRules(c, value as BoardSpec);
  return c.fields;
}

const PROBE_PANEL = '/panels/0';

/**
 * The `checkBoardSpec` errors of a one-panel probe board holding `panel` (grid {0,0,6,6}), under
 * `/vis`, with pointers relative to the panel (`/vis/options/content`): the same rules as a save, in
 * the same order (plan #198 Part 3a §3.1; T24-014). A draft with any is never rendered.
 */
export function widgetVisErrors(panel: WidgetPanelSpec): FieldError[] {
  const probe: BoardSpec = {
    title: 'Probe',
    panels: [{ ...panel, grid: { x: 0, y: 0, w: 6, h: 6 } }],
    sections: [],
  };
  const vis = `${PROBE_PANEL}/vis`;
  return checkBoardSpec(probe)
    .filter((f) => f.pointer === vis || f.pointer.startsWith(`${vis}/`))
    .map((f) => ({ ...f, pointer: f.pointer.slice(PROBE_PANEL.length) }));
}

/** JSON with object keys sorted (UTF-16 code unit order) and no spaces. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
  return out;
}

/**
 * `<prefix>-<n>` with n one more than the largest `<prefix>-<n>` id of the board. Ids are unique
 * across panels and sections, so both count; n is a BigInt, so a suffix past 2^53 does not round
 * onto an id in use. When n + 1 no longer fits an id (40 characters), the lowest free
 * `<prefix>-<n>` is used.
 */
export function nextId(spec: BoardSpec, prefix: string): string {
  const used = new Set<string>(spec.sections.map((s) => s.id));
  for (const p of [...spec.panels, ...spec.sections.flatMap((s) => s.panels)]) used.add(p.id);
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0n;
  for (const id of used) {
    const m = pattern.exec(id);
    if (m?.[1] !== undefined) {
      const n = BigInt(m[1]);
      if (n > max) max = n;
    }
  }
  const next = `${prefix}-${String(max + 1n)}`;
  if (ID_PATTERN.test(next) && !used.has(next)) return next;
  // At most `used.size` ids are taken, so this ends within `used.size + 1` steps.
  for (let n = 1; ; n++) {
    const id = `${prefix}-${String(n)}`;
    if (!used.has(id)) return id;
  }
}

/**
 * True when `v` is a valid value of option `key` on a `kind` panel (plan #173 Part 3a §3.9): the
 * validator's own shape and rules, run on a one-panel board with only that key, report nothing at
 * the key. Rules between keys are not seen: min ≥ max and `textMode` with a grid layout are
 * `keepOptions`'; a `language` is checked as for `mode: code`, a board list's `query` as for
 * `mode: search` and its `tag` as for `mode: tag`. A key the kind does not allow is not valid.
 */
export function optionValueValid(kind: PanelVisKind, key: OptionKey, v: unknown): boolean {
  if (!OPTION_KEYS[kind].includes(key)) return false;
  // A key whose rule depends on `mode` is checked with the mode it belongs to.
  const mode =
    key === 'language'
      ? 'code'
      : kind !== 'boardList'
        ? null
        : key === 'query'
          ? 'search'
          : key === 'tag'
            ? 'tag'
            : null;
  const options: Record<string, unknown> = mode === null ? {} : { mode };
  // A gradient is checked with a fill opacity, the key it belongs to (board spec v20).
  if (key === 'gradientMode') options['fillOpacity'] = 0;
  // A dash is checked with the dash line style, the key it belongs to (board spec v22).
  if (key === 'dash') options['lineStyle'] = 'dash';
  // A connect span is checked with connect, the mode it belongs to (board spec v23).
  if (key === 'connectBelowMs') options['nulls'] = 'connect';
  // A bar chart's group mode is checked with a group label, the key it belongs to (board spec v30).
  if (kind === 'barchart' && key === 'groupMode') options['groupBy'] = 'g';
  options[key] = v;
  const panel = {
    id: 'p-1',
    title: '',
    grid: { x: 0, y: 0, w: 1, h: 1 },
    ...(isWidgetKind(kind) ? {} : { query: { lang: 'promql', text: 'up' } }),
    vis: { kind, options },
  };
  const at = `/panels/0/vis/options/${key}`;
  return !checkBoardSpec({ title: 'B', panels: [panel], sections: [] }).some(
    (f) => f.pointer === at || f.pointer.startsWith(`${at}/`),
  );
}

/** `p-<n>`: see `nextId`. */
export function nextPanelId(spec: BoardSpec): string {
  return nextId(spec, 'p');
}

/** `s-<n>`: see `nextId`. */
export function nextSectionId(spec: BoardSpec): string {
  return nextId(spec, 's');
}
