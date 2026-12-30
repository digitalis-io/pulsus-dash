/**
 * Legend name templates (board spec v10, the legend-name version, #204; T22-001): a panel's
 * `vis.legendFormat` names each series by the template with every `{{label}}` replaced by that
 * series' value of `label` (empty when the series has no such label). Without a template, or when
 * nothing comes of its labels, a series is named by its label set, or as one without labels
 * (`shownSeriesName`, #883). Only the shown name changes: keys, isolation,
 * selection and sort tie-breaks stay on the series key, so two series that render one name stay
 * two series.
 */
import { seriesName, type FrameData, type Labels, type SeriesFrame } from '../data/frames';
import type { HoverEvent } from '../engine/api';
import { t } from '../i18n/t';
import type { ExploreResult } from './autovis';

/** The most code points a template holds (the server's `maxLegendFormatRunes`). */
export const MAX_LEGEND_FORMAT = 256;

/**
 * A placeholder: `{{`, optional spaces, a label name (the PromQL label pattern), optional spaces,
 * `}}`. Any other brace text is literal.
 */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** 1 to 256 code points (the server rule, `board.legendFormat.invalid`). */
export function isLegendFormat(s: string): boolean {
  // Code points, not UTF-16 units: a code point outside the BMP counts once.
  if (s.length === 0 || s.length > 2 * MAX_LEGEND_FORMAT) return false;
  return s.length <= MAX_LEGEND_FORMAT || Array.from(s).length <= MAX_LEGEND_FORMAT;
}

/** `seriesName(labels)`, or "(no labels)" when every value is empty: a name to point at (#883). */
export function shownSeriesName(labels: Labels): string {
  return Object.values(labels).some((v) => v !== '') ? seriesName(labels) : t('series.noLabels');
}

/**
 * `format` with each `{{label}}` replaced by `labels[label]`, or '' when the label is absent. When its
 * placeholders leave nothing to read, `otherwise`: the series' own name unless the caller has a better one.
 */
export function renderLegendFormat(format: string, labels: Labels, otherwise?: string): string {
  // A replacer function: a value is inserted as it is (no `$&` patterns, never re-read).
  const text = format.replace(PLACEHOLDER, (_whole, name: string) =>
    Object.hasOwn(labels, name) ? (labels[name] ?? '') : '',
  );
  return text !== format && text.trim() === '' ? (otherwise ?? shownSeriesName(labels)) : text;
}

/** The shown name of a series: the template rendered, or `shownSeriesName` without one. */
export function displayName(labels: Labels, format: string | null): string {
  return format === null ? shownSeriesName(labels) : renderLegendFormat(format, labels);
}

/** The shown name of a series: its own `name` (a multi-query panel's, #204), else `displayName`. */
export function seriesDisplayName(
  s: { readonly labels: Labels; readonly name?: string },
  format: string | null,
): string {
  return s.name ?? displayName(s.labels, format);
}

/**
 * `series` each named by `format` (`seriesDisplayName`: a series' own name first), for a chart that
 * draws its own row names (the state timeline). The same array without a template, so the engines'
 * own names stand.
 */
export function namedSeries(
  series: readonly SeriesFrame[],
  format: string | null,
): readonly SeriesFrame[] {
  if (format === null) return series;
  return series.map((s) =>
    s.name === undefined ? { ...s, name: seriesDisplayName(s, format) } : s,
  );
}

/** Series key → shown name. */
export type SeriesNames = ReadonlyMap<string, string>;

/** Per frame, by template ('' for none: a template is never empty). */
const namesOf = new WeakMap<FrameData, Map<string, SeriesNames>>();

/**
 * The shown names of a series frame's series by key (cached per frame and template); null without
 * a template or a series of its own name (#204), or for a frame without series (the engines' own
 * names stand). Then only the series whose labels are all empty are in it, if there are any: the
 * engines have no name for them.
 */
export function seriesNames(data: FrameData, format: string | null): SeriesNames | null {
  if (data.kind !== 'series') return null;
  const own = format === null && !data.series.some((s) => s.name !== undefined);
  const named = own
    ? data.series.filter((s) => shownSeriesName(s.labels) !== seriesName(s.labels))
    : data.series;
  if (own && named.length === 0) return null;
  let byFormat = namesOf.get(data);
  if (byFormat === undefined) {
    byFormat = new Map();
    namesOf.set(data, byFormat);
  }
  let names = byFormat.get(format ?? '');
  if (names === undefined) {
    names = new Map(named.map((s) => [s.key, seriesDisplayName(s, format)]));
    byFormat.set(format ?? '', names);
  }
  return names;
}

/**
 * The hover event with each row named by `names` (rows of other keys keep their names): both
 * engines name rows by the full label set, so the tooltip and the crosshair text read the shown
 * names through this. `h` itself when there is nothing to rename.
 */
export function namedHover(h: HoverEvent | null, names: SeriesNames | null): HoverEvent | null {
  if (h === null || names === null || h.tMs === null || h.rows.length === 0) return h;
  return { ...h, rows: h.rows.map((r) => ({ ...r, name: names.get(r.key) ?? r.name })) };
}

const codeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The label names of a result's series, once each, in code unit order (the editor's hint). */
export function resultLabelNames(r: ExploreResult): string[] {
  if (r.kind !== 'series') return [];
  const names = new Set<string>();
  for (const s of r.series) for (const k of Object.keys(s.labels)) names.add(k);
  return [...names].sort(codeUnits);
}
