/**
 * The text of a field error (plan #61 Part B §3.5, Appendix B-A §A.3): `message_key` → the
 * catalogue id `field.<key>` (T08-027). Unknown keys fall back to the generic "could not be read".
 * A save's errors read through `saveFieldMessage` (an older server's geomap, tags, units,
 * variables, legend name, list legend, legend table, log display, refresh and zone, instant stat, table, bar
 * chart, pie, bar gauge or histogram, grouped bars, field overrides, or multiple queries refusal).
 */
import type { BoardSpec, FieldError, PanelSpec } from '../api/types';
import { messages } from '../i18n/messages.en-GB';
import { panelMessages } from '../i18n/messages.panels';
import { t, type MessageId } from '../i18n/t';
import { tp, type PanelMessageId } from './t';

function isMessageId(id: string): id is MessageId {
  return Object.hasOwn(messages, id);
}

export function fieldMessage(key: string): string {
  const id = `field.${key}`;
  // The newer ones load with a board (#888).
  if (Object.hasOwn(panelMessages, id)) return tp(id as PanelMessageId);
  return t(isMessageId(id) ? id : 'field.board.json.invalid');
}

const KIND_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)\/vis\/kind$/;

/**
 * The text of a save's field error on `spec` (plan #234 Part 1 §4.5): a server older than board spec
 * v7 refuses a geomap panel with `board.vis.kind.invalid` at its `/vis/kind`, shown as "This server
 * does not support map panels yet"; every other error keeps its own text (a v7 server never reports
 * the geomap as an invalid kind).
 */
export function saveFieldMessage(spec: BoardSpec, f: FieldError): string {
  if (geomapUnsupported(spec, f)) return t('board.save.geomapUnsupported');
  if (stateTimelineUnsupported(spec, f)) return t('board.save.stateTimelineUnsupported');
  if (tableUnsupported(spec, f)) return t('board.save.tableUnsupported');
  if (gaugeUnsupported(spec, f)) return t('board.save.gaugeUnsupported');
  if (tagsUnsupported(f)) return t('board.save.tagsUnsupported');
  if (unitsUnsupported(f)) return t('board.save.unitsUnsupported');
  if (variablesUnsupported(f)) return t('board.save.variablesUnsupported');
  if (legendFormatUnsupported(f)) return t('board.save.legendFormatUnsupported');
  if (legendTableUnsupported(spec, f)) return tp('board.save.legendTableUnsupported');
  if (legendListUnsupported(spec, f)) return t('board.save.legendListUnsupported');
  if (logDisplayUnsupported(spec, f)) return t('board.save.logDisplayUnsupported');
  if (refreshZoneUnsupported(f)) return t('board.save.refreshZoneUnsupported');
  if (tableInstantUnsupported(spec, f)) return t('board.save.tableInstantUnsupported');
  if (instantKindsUnsupported(spec, f)) return t('board.save.instantKindsUnsupported');
  if (groupedBarsUnsupported(spec, f)) return t('board.save.groupedBarsUnsupported');
  if (fieldsUnsupported(f)) return t('board.save.fieldsUnsupported');
  if (fieldStyleUnsupported(f)) return t('board.save.fieldStyleUnsupported');
  if (fieldColourUnsupported(f)) return tp('board.save.fieldColourUnsupported');
  if (statInstantUnsupported(f)) return t('board.save.statInstantUnsupported');
  if (queriesUnsupported(f)) return t('board.save.queriesUnsupported');
  if (styleUnsupported(f)) return t('board.save.styleUnsupported');
  if (stepUnsupported(f)) return tp('board.save.stepUnsupported');
  if (allModeUnsupported(f)) return tp('board.save.allModeUnsupported');
  if (descriptionUnsupported(f)) return tp('board.save.descriptionUnsupported');
  return fieldMessage(f.messageKey);
}

/**
 * Whether `f` is an older server's refusal of a panel's description (VIZ-152): a server before the
 * description version answers `board.json.unknownKey` at the panel's `…/description`.
 */
export function descriptionUnsupported(f: FieldError): boolean {
  return (
    f.messageKey === 'board.json.unknownKey' &&
    /^(?:\/sections\/\d+)?\/panels\/\d+\/description$/.test(f.pointer)
  );
}

/**
 * The text of the panel editor's `…/vis/kind` error for a panel of `kind` (§4.5): an older
 * server's `board.vis.kind.invalid` on a geomap reads as the unsupported-kind text, as on the board.
 */
export function kindFieldMessage(kind: string, messageKey: string): string {
  if (messageKey !== 'board.vis.kind.invalid') return fieldMessage(messageKey);
  if (kind === 'geomap') return t('board.save.geomapUnsupported');
  if (kind === 'stateTimeline') return t('board.save.stateTimelineUnsupported');
  if (TABLE_KINDS.includes(kind)) return t('board.save.tableUnsupported');
  if (GAUGE_KINDS.includes(kind)) return t('board.save.gaugeUnsupported');
  return fieldMessage(messageKey);
}

/** The kind of the panel `f` names as an invalid kind, if any. */
function refusedKind(spec: BoardSpec, f: FieldError): string | undefined {
  const m = f.messageKey === 'board.vis.kind.invalid' ? KIND_POINTER.exec(f.pointer) : null;
  if (m === null) return undefined;
  const panels = m[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  return panels?.[Number(m[2])]?.vis.kind;
}

/** Whether `f` is an older server's refusal of a geomap panel of `spec` (§4.5). */
export function geomapUnsupported(spec: BoardSpec, f: FieldError): boolean {
  return refusedKind(spec, f) === 'geomap';
}

/** The kinds of the table version (#414, T22 §4.7.8). */
const TABLE_KINDS: readonly string[] = ['table', 'bargauge'];

/** The kinds of the gauge version (#430, T22 §4.8.2). */
const GAUGE_KINDS: readonly string[] = ['gauge', 'bullet'];

const TARGET_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)\/vis\/options\/target$/;

/**
 * Whether `f` is an older server's refusal of a gauge or bullet panel of `spec` (#430, T22 §4.8.2):
 * a server before the gauge version answers `board.vis.kind.invalid` at its `…/vis/kind`, or
 * `board.json.unknownKey` at an auto panel's `…/vis/options/target`, shown as "This server does
 * not support gauge panels yet". A target on another kind is this server's own refusal.
 */
export function gaugeUnsupported(spec: BoardSpec, f: FieldError): boolean {
  const k = refusedKind(spec, f);
  if (k !== undefined) return GAUGE_KINDS.includes(k);
  const m = f.messageKey === 'board.json.unknownKey' ? TARGET_POINTER.exec(f.pointer) : null;
  if (m === null) return false;
  const panels = m[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  const kind = panels?.[Number(m[2])]?.vis.kind;
  return kind === 'auto' || kind === 'bullet';
}

/**
 * Whether `f` is an older server's refusal of a table or bar gauge panel of `spec` (#414, T22
 * §4.7.8): a server before the table version answers `board.vis.kind.invalid` at its
 * `…/vis/kind`, shown as "This server does not support table panels yet".
 */
export function tableUnsupported(spec: BoardSpec, f: FieldError): boolean {
  const k = refusedKind(spec, f);
  return k !== undefined && TABLE_KINDS.includes(k);
}

/**
 * Whether `f` is an older server's refusal of a state timeline panel of `spec` (#170): a server
 * before the state-timeline version answers `board.vis.kind.invalid` at its `/vis/kind`.
 */
export function stateTimelineUnsupported(spec: BoardSpec, f: FieldError): boolean {
  return refusedKind(spec, f) === 'stateTimeline';
}

/**
 * Whether `f` is an older server's refusal of board tags (plan #216 Part 2b §3.2; T24-029): a
 * server before the tags version answers `board.json.unknownKey` at `/tags`, shown as "This server
 * does not accept board tags yet".
 */
export function tagsUnsupported(f: FieldError): boolean {
  return f.pointer === '/tags' && f.messageKey === 'board.json.unknownKey';
}

const UNIT_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/unit$/;

/**
 * Whether `f` is an older server's refusal of a panel unit (#290 §4.4): a server before the units
 * version answers `board.json.unknownKey` at a panel's `…/vis/unit`, shown as "This server does not
 * support panel units yet". (A units-version server refuses a unit only on a widget, which the
 * client's own check blocks before the save.)
 */
export function unitsUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && UNIT_POINTER.test(f.pointer);
}

/**
 * Whether `f` is an older server's refusal of board variables (#289 §3.2): a server before the
 * variables version answers `board.json.unknownKey` at `/variables`, shown as "This server does not
 * support board variables yet".
 */
export function variablesUnsupported(f: FieldError): boolean {
  return f.pointer === '/variables' && f.messageKey === 'board.json.unknownKey';
}

const LEGEND_FORMAT_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/legendFormat$/;

/**
 * Whether `f` is an older server's refusal of a legend name template (#204): a server before the
 * legend-name version answers `board.json.unknownKey` at a panel's `…/vis/legendFormat`, shown as
 * "This server does not support legend names yet". (A legend-name server refuses one only on a
 * widget, which the client's own check blocks before the save.)
 */
export function legendFormatUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && LEGEND_FORMAT_POINTER.test(f.pointer);
}

const LEGEND_MODE_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)\/vis\/legend\/mode$/;
const LEGEND_LIST_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/legend\/(?:placement|value)$/;

/**
 * Whether `f` is an older server's refusal of a list legend of `spec` (#295): a server before the
 * legend-list version answers `board.legend.mode.invalid` at the `…/vis/legend/mode` of a list
 * legend, or `board.json.unknownKey` at its `…/legend/placement` or `…/legend/value`, shown as "This
 * server does not support list legends yet". (A legend-list server refuses a placement or value only
 * on another mode, which the client's own check blocks before the save.)
 */
export function legendListUnsupported(spec: BoardSpec, f: FieldError): boolean {
  const m = LEGEND_MODE_POINTER.exec(f.pointer);
  const panels = m?.[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  const vis = m === null ? undefined : panels?.[Number(m[2])]?.vis;
  return legendListRefused(vis, f);
}

/**
 * `legendListUnsupported` for a panel's `vis` (the panel editor's errors): `f` is at its legend's
 * placement or value as an unknown key, or at its mode as an invalid mode while the mode is list.
 */
export function legendListRefused(vis: PanelSpec['vis'] | undefined, f: FieldError): boolean {
  if (f.messageKey === 'board.json.unknownKey') return LEGEND_LIST_POINTER.test(f.pointer);
  return (
    f.messageKey === 'board.legend.mode.invalid' &&
    LEGEND_MODE_POINTER.test(f.pointer) &&
    vis !== undefined &&
    'legend' in vis &&
    vis.legend.mode === 'list'
  );
}

const LEGEND_PLACEMENT_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)\/vis\/legend\/placement$/;

/**
 * Whether `f` is an older server's refusal of a legend setting of board spec v41 (#888): a server before the
 * legend-table version answers `board.json.unknownKey` at a legend's `columns` or `sort`, or at the `placement` of a
 * table, shown as "This server does not support this legend setting yet".
 */
export function legendTableUnsupported(spec: BoardSpec, f: FieldError): boolean {
  const m = LEGEND_PLACEMENT_POINTER.exec(f.pointer);
  const panels = m?.[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  return legendTableRefused(m === null ? undefined : panels?.[Number(m[2])]?.vis, f);
}

/** `legendTableUnsupported` for a panel's `vis` (the panel editor's errors). */
export function legendTableRefused(vis: PanelSpec['vis'] | undefined, f: FieldError): boolean {
  if (f.messageKey !== 'board.json.unknownKey') return false;
  return (
    /\/vis\/legend\/(?:columns|sort)$/.test(f.pointer) ||
    (LEGEND_PLACEMENT_POINTER.test(f.pointer) &&
      vis !== undefined &&
      'legend' in vis &&
      vis.legend.mode === 'table')
  );
}

const LOG_OPTION_POINTER =
  /^(?:\/sections\/(\d+))?\/panels\/(\d+)\/vis\/options\/(?:wrap|order|rowLabels|level|minimap|prettify|dedupe|mode|patternBaseline)$/;

/**
 * Whether `f` is an older server's refusal of a Logs panel's display options of `spec` (#298): a
 * server before the log-display version answers `board.json.unknownKey` at its `…/vis/options/wrap`,
 * `order`, `rowLabels` or `level` (and one before the log-view version, #370, at `minimap` or
 * `prettify`, before the log-dedupe version, #372, at `dedupe`, or before the log-patterns version,
 * #376, at `mode` or `patternBaseline`), shown as "This server does not support saved log display
 * options yet". On another kind the key is refused by the client's own check, which keeps its text.
 */
export function logDisplayUnsupported(spec: BoardSpec, f: FieldError): boolean {
  const m = f.messageKey === 'board.json.unknownKey' ? LOG_OPTION_POINTER.exec(f.pointer) : null;
  if (m === null) return false;
  const panels = m[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  return logDisplayRefused(panels?.[Number(m[2])]?.vis, f);
}

/** `logDisplayUnsupported` for a panel's `vis` (the panel editor's errors). */
export function logDisplayRefused(vis: PanelSpec['vis'] | undefined, f: FieldError): boolean {
  return (
    vis?.kind === 'logs' &&
    f.messageKey === 'board.json.unknownKey' &&
    LOG_OPTION_POINTER.test(f.pointer)
  );
}

/**
 * Whether `f` is an older server's refusal of the board's saved refresh or zone (#294): a server
 * before the refresh-zone version answers `board.json.unknownKey` at `/refresh` or `/timeZone`,
 * shown as "This server does not support a saved refresh or time zone yet".
 */
export function refreshZoneUnsupported(f: FieldError): boolean {
  return (
    (f.pointer === '/refresh' || f.pointer === '/timeZone') &&
    f.messageKey === 'board.json.unknownKey'
  );
}

const QUERY_TYPE_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/options\/queryType$/;

/**
 * Whether `f` is an older server's refusal of a stat's query type (#292): a server before the
 * stat-instant version answers `board.json.unknownKey` at a panel's `…/vis/options/queryType`, shown
 * as "This server does not support instant stat panels yet". (The client's own check refuses the
 * key on another kind before the save.)
 */
export function statInstantUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && QUERY_TYPE_POINTER.test(f.pointer);
}

const PANEL_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)\//;

/**
 * Whether `f` is an older server's refusal of a table's query type (T22-020): a server before the
 * table-instant version (board spec v25) answers `board.json.unknownKey` at a table panel's
 * `…/vis/options/queryType`, shown as "This server does not support instant table panels yet".
 */
export function tableInstantUnsupported(spec: BoardSpec, f: FieldError): boolean {
  return statInstantUnsupported(f) && kindAt(spec, f.pointer) === 'table';
}

/** The `vis.kind` of the panel `pointer` points into, or undefined. */
function kindAt(spec: BoardSpec, pointer: string): string | undefined {
  const m = PANEL_POINTER.exec(pointer);
  if (m === null) return undefined;
  const panels = m[1] === undefined ? spec.panels : spec.sections[Number(m[1])]?.panels;
  return panels?.[Number(m[2])]?.vis.kind;
}

/** The kinds that take `queryType` from board spec v29, the instant-kinds version (#551). */
export const INSTANT_V29_KINDS: readonly string[] = ['barchart', 'pie', 'bargauge', 'histogram'];

/**
 * Whether `f` is an older server's refusal (before v29, the instant-kinds version, #551) of the
 * query type of a bar chart, pie, bar gauge or histogram: `board.json.unknownKey` at its
 * `…/vis/options/queryType`, shown as "This server does not support instant bar charts, pies, bar
 * gauges or histograms yet".
 */
export function instantKindsUnsupported(spec: BoardSpec, f: FieldError): boolean {
  return statInstantUnsupported(f) && INSTANT_V29_KINDS.includes(kindAt(spec, f.pointer) ?? '');
}

const GROUP_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/options\/(?:groupBy|groupMode)$/;

/**
 * Whether `f` is an older server's refusal (before v30, the grouped-bars version, #434, T22
 * §4.9.2) of a bar chart's groups: `board.json.unknownKey` at its `…/vis/options/groupBy` or
 * `…/groupMode`, shown as "This server does not support grouped bars yet". (A histogram takes both
 * keys on every server since v21: its refusal is its own.)
 */
export function groupedBarsUnsupported(spec: BoardSpec, f: FieldError): boolean {
  return (
    f.messageKey === 'board.json.unknownKey' &&
    GROUP_POINTER.test(f.pointer) &&
    kindAt(spec, f.pointer) === 'barchart'
  );
}

const FIELDS_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/fields$/;

/**
 * Whether `f` is an older server's refusal (before v31, the field-config version, #421, T28 §6)
 * of a panel's field configuration: `board.json.unknownKey` at its `…/vis/fields`, shown as "This
 * server does not support field overrides yet". (A later part's key under it is its own refusal.)
 */
export function fieldsUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && FIELDS_POINTER.test(f.pointer);
}

const FIELD_STYLE_POINTER =
  /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/fields\/overrides\/\d+\/set\/style$/;

/**
 * Whether `f` is an older server's refusal (before v34, the field-style version, #565) of one
 * series' own style, shown as "This server does not support a style per series yet".
 */
export function fieldStyleUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && FIELD_STYLE_POINTER.test(f.pointer);
}

/** Whether `f` is an older server's refusal (before v42, the field-colour version, #888) of a colour of its own. */
export function fieldColourUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && /\/vis\/fields\/.+\/colour$/.test(f.pointer);
}

const QUERIES_POINTER = /^(?:\/sections\/\d+)?\/panels\/\d+\/queries$/;

/**
 * Whether `f` is an older server's refusal of a multi-query panel (#204): a server before the
 * multi-query version answers `board.json.unknownKey` at a panel's `…/queries`, shown as "This
 * server does not support multiple queries yet".
 */
export function queriesUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && QUERIES_POINTER.test(f.pointer);
}

const STEP_POINTER =
  /^(?:\/sections\/\d+)?\/panels\/\d+\/(?:minStep|(?:query|queries\/\d+)\/dataInterval)$/;

/**
 * Whether `f` is an older server's refusal (before v37, the min-step version, ADR-0092) of a panel's
 * minimum step or a query's data interval. (On a widget or an expression the client's own check
 * refuses them before the save.)
 */
export function stepUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && STEP_POINTER.test(f.pointer);
}

/** Whether `f` is an older server's refusal (before v38, the all-listed version) of a variable's `allMode`. */
export function allModeUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && /^\/variables\/\d+\/allMode$/.test(f.pointer);
}

const STYLE_POINTER =
  /^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/options\/(?:fillOpacity|gradientMode|stack|stackGroup|drawStyle|lineWidth|lineStyle|dash|showPoints|pointSize|transform|barWidth|barAlignment|lineInterpolation|nulls|connectBelowMs|gapAboveMs|colourBy|pieStyle|tooltip(?:\/(?:mode|sort))?)$|^(?:\/sections\/\d+)?\/panels\/\d+\/vis\/axes$/;

/**
 * Whether `f` is an older server's refusal of a line's style options (#405, T27 §6) or a pie's style (T22 §6.5.3): a server
 * before the style version answers `board.json.unknownKey` at a panel's `…/vis/options/fillOpacity`
 * (or `gradientMode`, `stack`, `stackGroup`; from #406 the draw-style keys of v22, `drawStyle`
 * to `barAlignment`; from #407 the interpolation keys of v23, `lineInterpolation`, `nulls`,
 * `connectBelowMs` and `gapAboveMs`; from #408 the axes of v24, at `…/vis/axes`; from #484 v27's
 * `colourBy`; from #583 v32's `tooltip` and its members; v35's `pieStyle`), shown as "This server does not support these style
 * options yet". (The client's own check refuses the keys on another kind before the save.)
 */
export function styleUnsupported(f: FieldError): boolean {
  return f.messageKey === 'board.json.unknownKey' && STYLE_POINTER.test(f.pointer);
}
