/** The text of a chart frame (plan #58 §3.5, §3.8): summary label, crosshair, rows, issues. */
import type { FrameDataIssue } from '../data/frames';
import { shownSeriesName } from '../vis/legendFormat';
import type {
  EventKind,
  EventMarker,
  FieldFormat,
  FrameData,
  FrameSummary,
  HoverEvent,
  HoverRow,
  ThresholdState,
  TimeHoverEvent,
  TooltipMode,
  TooltipSort,
  Unit,
  VisSpec,
  TimeWindow,
} from '../engine/api';
import { formatClockSpan, formatRangeShort, formatTime, formatValue } from '../i18n/format';
import { minStep } from '../engine/canvas2d/columns';
import { space } from '../styles/tokens';
import { t, type MessageId } from '../i18n/t';
import { segmentText } from './stateText';
import { formatField } from '../vis/fieldFormat';
import { plainFormat } from '../vis/mappedLooks';
import { tooltipOf } from '../vis/tooltip';

/** The most and the fewest rows in a column of the tooltip, and its most columns. */
export const TOOLTIP_ROWS = 20;
const TOOLTIP_MIN_ROWS = 8;
const TOOLTIP_COLUMNS = 4;
/** A row with the space under it, and all of the card but its rows, CSS px. */
const ROW_HEIGHT = 19;
const CARD_CHROME = 120;
/** The page's width that a column needs, CSS px. */
const COLUMN_WIDTH = 280;

/** The kinds `summaryBase` names (a geomap and a histogram have their own labels). */
const KIND: Readonly<Record<Exclude<VisSpec['kind'], 'geomap' | 'histogram'>, MessageId>> = {
  line: 'chart.kind.line',
  bars: 'chart.kind.bars',
  heatmap: 'chart.kind.heatmap',
  stat: 'chart.kind.stat',
  barchart: 'chart.kind.barchart',
  pie: 'chart.kind.pie',
  stateTimeline: 'chart.kind.stateTimeline',
  bargauge: 'chart.kind.bargauge',
  gauge: 'chart.kind.gauge',
  bullet: 'chart.kind.bullet',
};

/**
 * The state names of `StateEncoding[s].label`, read here by id: the e2e specs import this module
 * in Node, where `StateEncoding`'s CSS module does not load.
 */
const STATE_LABEL: Readonly<Record<ThresholdState, MessageId>> = {
  watch: 'state.watch',
  degraded: 'state.degraded',
  failing: 'state.failing',
};

const EVENT_KIND: Readonly<Record<EventKind, MessageId>> = {
  deploy: 'event.kind.deploy',
  config: 'event.kind.config',
  flag: 'event.kind.flag',
  annotation: 'event.kind.annotation',
};

/**
 * The tooltip and accessible name of an event label box (plan #64 Part C §3.7): per member,
 * `{kind} · {title} · {time}`, with `–{end}` when it is ranged, joined by '; '.
 */
export function eventText(
  ids: readonly string[],
  events: ReadonlyMap<string, EventMarker>,
  tz: string,
): string {
  const out: string[] = [];
  for (const id of ids) {
    const e = events.get(id);
    if (e === undefined) continue;
    const end = e.endMs === null ? '' : `–${formatTime(e.endMs, tz)}`;
    out.push(`${t(EVENT_KIND[e.kind])} · ${e.title} · ${formatTime(e.atMs, tz)}${end}`);
  }
  return out.join('; ');
}

/** The unit of the values a frame reports: heatmap counts use `countUnit`. */
export function valueUnit(spec: VisSpec): Unit {
  return spec.kind === 'heatmap' ? spec.countUnit : spec.unit;
}

/**
 * The left edge of a tooltip `width` px wide beside `xCss` (CSS px in the frame): a gap to the
 * right, flipped to the left at the frame's right edge (`hostWidth`).
 */
export function tooltipLeft(xCss: number, width: number, hostWidth: number): number {
  const left = xCss + space['3'];
  return left + width > hostWidth ? xCss - space['3'] - width : left;
}

/**
 * A hover row's value in `unit`; a missing one (NaN: a line that draws it as 0, `nulls` `zero`,
 * T27-002) reads "no value".
 */
export function rowValueText(v: number, unit: Unit, format?: FieldFormat): string {
  // A row's field format (#421, ADR-0071): its unit, decimals and no-value text.
  if (format !== undefined) return formatField(v, format, t('chart.tooltip.noValue'));
  return Number.isNaN(v) ? t('chart.tooltip.noValue') : formatValue(v, unit);
}

/** A line's field format of `key` (#421, ADR-0071); undefined for another kind or no format. */
export function rowFormat(spec: VisSpec, key: string): FieldFormat | undefined {
  return spec.kind === 'line' ? spec.fieldFormat?.[key] : undefined;
}

/**
 * The note of what a line's axes do not show (T27-006, #408): "N ≤ 0 not shown" on a log axis and
 * the T22 note "K values outside the fixed range", joined by " · "; '' for none.
 */
export function axisNoteText(e: {
  readonly nonPositive: number;
  readonly outside: number;
}): string {
  const parts: string[] = [];
  if (e.nonPositive > 0) parts.push(t('chart.axis.nonPositive', { n: e.nonPositive }));
  if (e.outside > 0) {
    parts.push(t(e.outside === 1 ? 'coverage.outsideOne' : 'coverage.outside', { n: e.outside }));
  }
  return parts.join(' · ');
}

/**
 * The tooltip's row order (T27-016), one order for the card, the keyboard's rows, the value text,
 * the colour bar's caret and the 3D near lanes. `desc`: value descending; `asc`: value ascending;
 * in both a missing value (NaN) last and equal values by name ascending. `none`: the rows' draw
 * order (the legend's), unchanged.
 */
export function sortedRows(rows: readonly HoverRow[], sort: TooltipSort = 'desc'): HoverRow[] {
  if (sort === 'none') return [...rows];
  const sign = sort === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const na = Number.isNaN(a.value);
    const nb = Number.isNaN(b.value);
    if (na !== nb) return na ? 1 : -1;
    if (!na && a.value !== b.value) return sign * (a.value - b.value);
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/**
 * The series a time chart's own hover emphasises (#535): the keyboard crosshair's selected row of
 * `sortedRows` in the tooltip's `sort`, else the line under the pointer (`lane`), in `single` else the one
 * that the card is about (`nearest`); null for none, no hover or no rows.
 */
export function emphasisKey(
  h: HoverEvent | null,
  selected: number,
  sort: TooltipSort = 'desc',
  mode: TooltipMode = 'all',
): string | null {
  if (h === null || h.tMs === null) return null;
  if (h.source === 'keyboard') return sortedRows(h.rows, sort)[selected]?.key ?? null;
  if ('item' in h) return null;
  return h.lane ?? (mode === 'single' ? h.nearest : undefined) ?? null;
}

/**
 * The single mode's row (T27-016): the keyboard's selected row of `ordered`; under the pointer the
 * hovered line's row (`lane`, T27-014), else the row drawn nearest the pointer's y (`nearest`);
 * null for none.
 */
export function singleRow(
  h: TimeHoverEvent,
  ordered: readonly HoverRow[],
  selected: number,
): HoverRow | null {
  if (h.source === 'keyboard') return ordered[selected] ?? null;
  const key = h.lane ?? h.nearest;
  return key === undefined ? null : (ordered.find((r) => r.key === key) ?? null);
}

/**
 * Whether the crosshair tooltip shows a card (T27-016, plan #583 §4.2): none for no hover or in
 * `hidden`; in `single` (2D) none without its row (`singleRow`). The crosshair, the time pill, the
 * emphasis and the value text stay whatever this says.
 */
export function hasCard(
  h: HoverEvent | null,
  mode: TooltipMode,
  sort: TooltipSort,
  selected: number,
  lanes3d: boolean,
): boolean {
  if (h === null || mode === 'hidden') return false;
  if (mode === 'all' || lanes3d || h.tMs === null || 'item' in h) return true;
  return singleRow(h, sortedRows(h.rows, sort), selected) !== null;
}

/** How the tooltip lays out its rows: at most `columns` × `rows` of them. */
export interface TooltipGrid {
  readonly columns: number;
  readonly rows: number;
}

/**
 * The grid for `n` rows on a page `width` CSS px wide where the card has `height` px over or under the
 * plot: columns as tall as that, so that the card leaves the plot free, and as many as it takes.
 */
export function tooltipGrid(n: number, width: number, height: number): TooltipGrid {
  const tall = Math.floor((height - 2 * space['2'] - CARD_CHROME) / ROW_HEIGHT);
  const rows = Math.max(TOOLTIP_MIN_ROWS, Math.min(TOOLTIP_ROWS, tall));
  const fit = Math.floor((width - 2 * space['4']) / COLUMN_WIDTH);
  return { columns: Math.max(1, Math.min(TOOLTIP_COLUMNS, Math.ceil(n / rows), fit)), rows };
}

/** `name{k="v", …}`, as `seriesName` writes it, and one of its pairs. */
const SERIES = /^([A-Za-z_:][\w:.]*)?\{((?:[A-Za-z_][\w.]*="(?:[^"\\]|\\.)*"(?:, )?)+)\}$/;
/** The query that a series is of, and how much earlier, round its name on the PromQL page: `A · {k="v"} · 1d earlier`. */
const AROUND = /^(?:([A-Z]) · )?(.*?)(?: · ([\dsmhdwy]+ earlier))?$/s;
const PAIR = /([A-Za-z_][\w.]*)="((?:[^"\\]|\\.)*)"/g;

interface Named {
  readonly metric: string;
  readonly labels: ReadonlyMap<string, string>;
  /** The query, where there are several. */
  readonly query: string;
  readonly when: string;
  /** What it is called without labels; empty: it has some. */
  readonly plain: string;
}
/** The names read last: a pointer on its way asks for the same ones at every move. */
const read = new Map<string, Named | null>();
const READ_MAX = 2_000;

function named(name: string): Named | null {
  const known = read.get(name);
  if (known !== undefined) return known;
  const [, query = '', bare = '', when = ''] = AROUND.exec(name) ?? [];
  const m = SERIES.exec(bare);
  const out =
    m === null && query === ''
      ? null
      : {
          metric: m?.[1] ?? '',
          labels: new Map([...(m?.[2] ?? '').matchAll(PAIR)].map((x) => [x[1] ?? '', x[2] ?? ''])),
          query,
          when,
          plain: m === null ? bare : '',
        };
  if (read.size >= READ_MAX) read.clear();
  read.set(name, out);
  return out;
}

/** Names as short as this are listed whole when their series have different labels. */
const SHORT_NAME = 48;

/**
 * The labels that tell the rows apart, as `pod` for `{pod="a"}` and `{pod="b"}`, with each row's values of them in
 * that order: the card says the labels once, and what is the same everywhere not at all. Null for a row alone,
 * for names that aren't label sets of one metric (of one for each query), and where short names say it better.
 */
export function rowLabels(
  rows: readonly HoverRow[],
): { readonly label: string; readonly values: ReadonlyMap<string, string> } | null {
  if (rows.length < 2) return null;
  const all: Named[] = [];
  const metrics = new Map<string, string>();
  for (const r of rows) {
    const n = named(r.name);
    if (n === null || n.metric !== (metrics.get(n.query) ?? n.metric)) return null;
    metrics.set(n.query, n.metric);
    all.push(n);
  }
  const names = new Set(all.flatMap((n) => [...n.labels.keys()]));
  const differ = [...names]
    .filter((k) => all.some((n) => n.labels.get(k) !== all[0]?.labels.get(k)))
    .sort();
  if (differ.length === 0) {
    // A line and the same earlier: the name once.
    if (!all.some((n) => n.when !== '' && n.plain === '')) return null;
    const earlier = rows.flatMap((r, i) => {
      const { query = '', when = '' } = all[i] ?? {};
      return when === '' ? [] : [[r.key, query === '' ? when : `${query} · ${when}`] as const];
    });
    return { label: '', values: new Map(earlier) };
  }
  const isWhole = all.every((n) => differ.every((k) => (n.labels.get(k) ?? '') !== ''));
  if (!isWhole && rows.every((r) => r.name.length <= SHORT_NAME)) return null;
  const values = new Map<string, string>();
  rows.forEach((r, i) => {
    const n = all[i];
    const own = n?.plain || differ.map((k) => n?.labels.get(k) || '–').join(', ');
    values.set(r.key, [n?.query, own, n?.when].filter((x) => x).join(' · '));
  });
  return { label: differ.join(', '), values };
}

/**
 * The rows shown of `n` where `room` fit, as [start, end). The pointer's list starts with the first and
 * never moves with the pointer; the keyboard's moves only to keep the selected row in the middle.
 */
export function rowWindow(n: number, room: number, selected: number | null): [number, number] {
  const from = selected === null ? 0 : Math.max(0, selected - Math.floor(room / 2));
  const start = Math.min(Math.max(0, n - room), from);
  return [start, Math.min(n, start + room)];
}

/**
 * `Thresholds: {list}.` (#64 Part B §3.9.1): every threshold line of a line, bars or barchart spec, in spec
 * order, as `{state} {label}` joined by `; `, whether drawn, stacked, truncated or off-axis; ''
 * when there is none.
 */
export function thresholdsText(spec: VisSpec): string {
  const lines =
    spec.kind === 'line' ||
    spec.kind === 'bars' ||
    spec.kind === 'barchart' ||
    spec.kind === 'bargauge'
      ? (spec.thresholds ?? [])
      : [];
  if (lines.length === 0) return '';
  const list = lines.map((l) => `${t(STATE_LABEL[l.state])} ${l.label}`).join('; ');
  return t('chart.thresholds', { list });
}

/**
 * `{title}: {kind}, {count} {noun}, {range}. Min {min}, max {max}, last {last}.` (a bar chart:
 * `{title}: {count} bars.`, ADR-0028; a bar gauge: `{title}: bar gauge, {count} rows from {min} to
 * {max}.`, ADR-0047), then
 * `Y axis fixed at {min} to {max}.` while the value axis is pinned (#93), then the thresholds,
 * then `Events in view: {count}.` when the frame has event labels (ADR-0023).
 */
export function summaryLabel(spec: VisSpec, s: FrameSummary, tz: string): string {
  // The geomap's label is its title until its frame draws marks (#234 Part 2).
  if (spec.kind === 'geomap') return spec.title;
  if (spec.kind === 'histogram') return histogramLabel(spec.title, s);
  const base =
    spec.kind === 'barchart'
      ? t('chart.bar.label', { title: spec.title, count: s.seriesShown })
      : spec.kind === 'bargauge' && spec.tileScale !== undefined
        ? // No one range holds the rows (#565).
          t('chart.gauge.labelOwn', { title: spec.title, count: s.seriesShown })
        : spec.kind === 'bargauge'
          ? t('chart.gauge.label', {
              title: spec.title,
              count: s.seriesShown,
              min: formatValue(spec.scale.min, spec.unit),
              max: formatValue(spec.scale.max, spec.unit),
            })
          : summaryBase(spec, s, tz);
  const th = thresholdsText(spec);
  const withThresholds = th === '' ? base : `${base} ${th}`;
  let count = 0;
  for (const b of s.eventLabels) count += b.ids.length;
  return count === 0 ? withThresholds : `${withThresholds} ${t('chart.events', { count })}`;
}

/**
 * A histogram's label (T21-015, VIZ-068): `{title}: histogram, {bins} bins, {groups} groups.`, then
 * its summary facts ("median …; mode …").
 */
function histogramLabel(title: string, s: FrameSummary): string {
  const h = s.histogram;
  const base = t('chart.hist.label', { title, bins: h?.bins ?? 0, groups: h?.groups ?? 0 });
  const facts = s.facts?.current?.text;
  return facts === undefined ? base : `${base} ${facts}.`;
}

function summaryBase(
  spec: Exclude<VisSpec, { kind: 'geomap' | 'histogram' }>,
  s: FrameSummary,
  tz: string,
): string {
  const unit = valueUnit(spec);
  // Tiles can have formats of their own (#565): one that they all share is the label's too, and several in
  // one unit read in that unit. Tiles of several units have no common min and max; their buttons have the values.
  const own =
    spec.kind === 'stat' || spec.kind === 'gauge' || spec.kind === 'bullet'
      ? Object.values(spec.fieldFormat ?? {})
      : [];
  const plain: FieldFormat = { unit, decimals: null, noValue: null };
  const all = own.length < s.seriesTotal || own.length === 0 ? [...own, plain] : own;
  const several = (xs: readonly unknown[]): boolean =>
    new Set(xs.map((x) => JSON.stringify(x))).size > 1;
  const first = all[0] ?? plain;
  const format = several(all) ? { ...plain, unit: first.unit } : first;
  // The ends of a range are numbers; the value itself is what the tile shows (T28-005).
  const v = (x: number | null, f = plainFormat(format)): string =>
    x === null ? '—' : formatField(x, f);
  if (several(all.map((f) => f.unit))) {
    return t('chart.summaryOwn', {
      title: spec.title,
      kind: t(KIND[spec.kind]),
      count: s.seriesTotal,
      noun: t('chart.noun.series'),
      range: formatRangeShort(s.fromMs, s.toMs, tz),
    });
  }
  const text = t('chart.summary', {
    title: spec.title,
    kind: t(KIND[spec.kind]),
    count: s.seriesTotal,
    noun: t(spec.kind === 'heatmap' ? 'chart.noun.buckets' : 'chart.noun.series'),
    range: formatRangeShort(s.fromMs, s.toMs, tz),
    min: v(s.min),
    max: v(s.max),
    last: v(s.last, format),
  });
  const a = s.valueAxis;
  if (a?.manual !== true) return text;
  return `${text} ${t('chart.valueAxis.pinned', { min: v(a.min), max: v(a.max) })}`;
}

/** What the drawn bars say of a merged one: how, the drawn window's end and the steps there are. */
export interface BarsDrawn {
  readonly binned?: FrameSummary['binned'] | undefined;
  readonly toMs: number;
  readonly ts: Float64Array;
}

/** The bars of `data` as the summary `s` has them; null: not drawn, or no series. */
export function barsDrawn(data: FrameData, s: FrameSummary | null): BarsDrawn | null {
  if (s === null || data.kind !== 'series') return null;
  return { binned: s.binned, toMs: s.toMs, ts: data.series[0]?.timestamps ?? new Float64Array(0) };
}

/**
 * The step that the bar with the time `tMs` covers (#849, T02 §4.4): from it for counts, else up to it; a sum
 * of merged steps covers those it has (#854): `mergeBars` groups them at multiples of their number, and one cut by the
 * window's or the data's edge has fewer. Null for another kind, and without a step.
 */
export function barSpanOf(
  spec: VisSpec,
  tMs: number,
  drawn: BarsDrawn | null = null,
): TimeWindow | null {
  if (spec.kind !== 'bars' || spec.stepMs === undefined) return null;
  if (spec.counts !== true) return { fromMs: tMs - spec.stepMs, toMs: tMs };
  let last = tMs;
  if (drawn?.binned?.by === 'sum') {
    const group = drawn.binned.steps * minStep(drawn.ts);
    const end = Math.min((Math.floor(tMs / group) + 1) * group, drawn.toMs);
    for (const t of drawn.ts) if (t > last && t < end) last = t;
  }
  return { fromMs: tMs, toMs: last + spec.stepMs };
}

/** The span that a hover's time stands for: a heatmap's column (#857) or a bar's step; else null. */
export function hoverSpan(
  spec: VisSpec,
  h: HoverEvent | null,
  drawn: BarsDrawn | null = null,
): TimeWindow | null {
  if (h === null || h.tMs === null) return null;
  const toMs = 'toMs' in h ? h.toMs : undefined;
  return toMs === undefined ? barSpanOf(spec, h.tMs, drawn) : { fromMs: h.tMs, toMs };
}

/** The span's times (`formatClockSpan`). */
export const spanText = (s: TimeWindow, tz: string): string =>
  formatClockSpan(s.fromMs, s.toMs, tz);

/**
 * The slider's value text: the selected row of `sortedRows` in the spec's tooltip sort (T27-016)
 * at the crosshair, or the idle hint. Every tooltip mode reads it, `hidden` included.
 */
export function crosshairText(
  spec: VisSpec,
  h: HoverEvent | null,
  tz: string,
  selected = 0,
  drawn: BarsDrawn | null = null,
): string {
  if (h === null || h.tMs === null) return t('chart.crosshair.idle');
  // A state timeline's segment (T21 §4.2).
  if ('item' in h) return segmentText(h.item, valueUnit(spec), tz);
  const span = hoverSpan(spec, h, drawn);
  const time = span === null ? formatTime(h.tMs, tz) : spanText(span, tz);
  const rows = sortedRows(h.rows, tooltipOf(spec).sort);
  const i = Math.min(Math.max(0, selected), rows.length - 1);
  const row = rows[i];
  if (row === undefined) return time;
  return t('chart.crosshair.value', {
    time,
    name: row.name,
    value: rowValueText(row.value, valueUnit(spec), rowFormat(spec, row.key)),
    index: i + 1,
    total: rows.length,
  });
}

/** The reason an invalid frame cannot be drawn. */
export function issueText(i: FrameDataIssue): string {
  switch (i.code) {
    case 'kind':
      return t('chart.issue.kind');
    case 'key':
      return t('chart.issue.key', { key: i.key });
    case 'length':
      return t('chart.issue.length', { key: i.key, timestamps: i.timestamps, values: i.values });
    case 'order':
      return t('chart.issue.order', { key: i.key });
    case 'cells':
      return t('chart.issue.cells', { columns: i.columns, buckets: i.buckets, cells: i.cells });
    case 'bounds':
      return t('chart.issue.bounds');
    case 'finite':
      return t('chart.issue.finite');
    case 'grid':
      return t('chart.issue.grid', { key: i.key });
    case 'cap':
      return t('chart.issue.cap', { count: i.count, max: i.max });
    case 'parts':
      return t('chart.issue.parts', { n: i.parts });
    case 'geo':
      return t('chart.geo.invalid', { detail: i.detail });
    case 'bins':
      return t('chart.issue.bins');
  }
}

/** The most lane names the 3D summary lists; the rest are counted. */
export const MAX_LANE_NAMES = 50;

/**
 * The 3D view's lanes for assistive technology (owner decision 2026-11-30, T27 §4.3): "Lanes: a,
 * b, c." in data order by the lanes' shown names (`laneNames`, else each label set), the first
 * `MAX_LANE_NAMES`, then how many more; '' without series.
 */
export function lanesText(
  data: FrameData,
  shown: ReadonlyMap<string, string> | null = null,
): string {
  if (data.kind !== 'series' || data.series.length === 0) return '';
  const names = data.series
    .slice(0, MAX_LANE_NAMES)
    .map((s) => shown?.get(s.key) ?? shownSeriesName(s.labels));
  const more = data.series.length - names.length;
  return more > 0
    ? t('chart.lanesMore', { names: names.join(', '), count: more })
    : t('chart.lanes', { names: names.join(', ') });
}

/** The most other lanes the 3D tooltip lists beside the hovered one. */
export const NEAR_LANES = 5;

/**
 * The 3D tooltip's lanes (owner decision 2026-11-30): the hovered row, and the `NEAR_LANES` rows
 * nearest it in value at that time, in the tooltip's `sort` (T27-016; `none`: the rows' order),
 * and how many more there are. Null when the key has no row.
 */
export function nearestLanes(
  rows: readonly HoverRow[],
  key: string,
  sort: TooltipSort = 'desc',
): { readonly lane: HoverRow; readonly near: readonly HoverRow[]; readonly more: number } | null {
  const lane = rows.find((r) => r.key === key);
  if (lane === undefined) return null;
  // Lanes without a value at that time are not near anything.
  const others = rows.filter((r) => r.key !== key && !Number.isNaN(r.value));
  const chosen = new Set(
    [...others]
      .sort((a, b) => Math.abs(a.value - lane.value) - Math.abs(b.value - lane.value))
      .slice(0, NEAR_LANES),
  );
  const near = sortedRows(rows, sort).filter((r) => chosen.has(r));
  return { lane, near, more: others.length - near.length };
}
