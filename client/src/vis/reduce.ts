/**
 * Categorical transforms (T22 §5.2; plan #173 Part 1 §3.6, §4): pure and synchronous. The panel
 * merges duplicate series (T22-003, the shared `mergeKey`), reduces each series to a mark, names it
 * (T22-004, T22-005), sorts and caps the marks (T22-006), and derives the coverage meter text, the
 * table rows and CSV (T22-013) and the summary facts (T22-014) from every mark before the cap.
 */
import type { Sort } from '../boards/options';
import { csvCell } from '../data/csv';
import type { Completeness } from '../data/decode';
import {
  quoted,
  type CapCounts,
  type CategoryRow,
  type Coverage,
  type Labels,
  type Mark,
  type Reducer,
  type SeriesFrame,
  type State,
  type StatTile,
} from '../data/frames';
import type { FieldFormats, SummaryFacts, ThresholdState, ValueRange } from '../engine/api';
import { pieShare, pieWhole } from '../engine/canvas2d/pieLayout';
import { browserTimeZone, type Unit } from '../i18n/format';
import { t } from '../i18n/t';
import type { ExploreResult } from './autovis';
import { groupCoverageText } from './barGroups';
import { formatField, formatMark, formatOf, mappedText } from './fieldFormat';
import { isUnjudged, plainFormat } from './mappedLooks';
import { SCALAR_KEY } from './framePlan';
import { renderLegendFormat, shownSeriesName } from './legendFormat';
import { compensatedMean } from './mean';
import { mergeKey } from './merge';
import { deltaText } from './statDelta';
import { SEVERITY, stateOf, type Thresholds } from './thresholds';

export type { Sort };

/** The most bars a bar chart draws (T22-006), before the label fit. */
export const BAR_CAP = 200;
/** The least category band of a bar, in CSS px (T22-004). */
const BAND_PX = 14;
/** Above this many differing keys, a name uses all of them (no subset search, T22-004). */
const MAX_SUBSET_KEYS = 16;

const counts = new Intl.NumberFormat('en-GB');
/** A count, en-GB grouped (`1,000`). */
const count = (n: number): string => counts.format(n);

function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The bar cap for a category extent: min(200, ⌊extent / band⌋), the band 14 px unless given (a
 * grouped bar chart's is wider, T22-035); 0 without an extent.
 */
export function barCap(plotExtentCss: number, bandPx: number = BAND_PX): number {
  if (!(plotExtentCss > 0)) return 0;
  return Math.min(BAR_CAP, Math.floor(plotExtentCss / bandPx));
}

/**
 * Series with the same key combined into one (T22-003), in first-seen key order: `duplicates` is
 * Σ(size − 1) and `conflicts` the sum of each group's `mergeKey` conflicts. A key with one series
 * keeps that series as it is.
 */
export function mergeDuplicates(
  series: readonly SeriesFrame[],
  source: 'instant' | 'range',
): { series: SeriesFrame[]; duplicates: number; conflicts: number } {
  const byKey = new Map<string, SeriesFrame[]>();
  for (const s of series) {
    const list = byKey.get(s.key);
    if (list === undefined) byKey.set(s.key, [s]);
    else list.push(s);
  }
  const out: SeriesFrame[] = [];
  let duplicates = 0;
  let conflicts = 0;
  for (const [key, list] of byKey) {
    const first = list[0];
    if (first === undefined) continue;
    if (list.length === 1) {
      out.push(first);
      continue;
    }
    duplicates += list.length - 1;
    const m = mergeKey(list, source);
    conflicts += m.conflicts;
    out.push({
      key,
      labels: first.labels,
      timestamps: Float64Array.from(m.timestamps),
      values: Float64Array.from(m.values),
      ...(first.name === undefined ? {} : { name: first.name }),
    });
  }
  return { series: out, duplicates, conflicts };
}

/**
 * `r` over the finite samples of `s` (T22-003): the last or first finite sample, the mean
 * (compensated, `compensatedMean`), min, max or sum, or the number of finite samples. With no finite sample: NaN (`count`: 0).
 */
export function reduceSeries(s: SeriesFrame, r: Reducer): number {
  let n = 0;
  let first = NaN;
  let last = NaN;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of s.values) {
    if (!Number.isFinite(v)) continue;
    if (n === 0) first = v;
    last = v;
    n += 1;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (r === 'count') return n;
  if (n === 0) return NaN;
  switch (r) {
    case 'last':
      return last;
    case 'first':
      return first;
    case 'mean':
      // The server's arithmetic (#549): a stable top-k by mean keeps the series shown highest.
      return compensatedMean(s.values, true);
    case 'min':
      return min;
    case 'max':
      return max;
    case 'sum':
      return sum;
  }
}

/**
 * The effective label (T22-005): `categoryBy` when set; else the one label key, `__name__`
 * included, whose value varies across the series (absence counts as a value); null with fewer
 * than 2 series, or when no key or several keys vary. `exclude` (a bar chart's `groupBy`, T22-035)
 * is never found.
 */
export function effectiveLabel(
  series: readonly SeriesFrame[],
  categoryBy: string,
  exclude: string | null = null,
): string | null {
  if (categoryBy !== '') return categoryBy;
  if (series.length < 2) return null;
  const keys = new Set<string>();
  for (const s of series) for (const k of Object.keys(s.labels)) keys.add(k);
  let found: string | null = null;
  for (const k of keys) {
    if (k === exclude) continue;
    const first = series[0]?.labels[k];
    if (series.every((s) => s.labels[k] === first)) continue;
    if (found !== null) return null;
    found = k;
  }
  return found;
}

/**
 * A raw category value as a name: `JSON.stringify` when it could read as a marker — `other`, a
 * ` (<digits>)` ending, a leading `"` or a control character (T22-004 final pass (1)).
 */
export function shownRaw(v: string): string {
  const reserved = v === 'other' || / \(\d+\)$/.test(v) || v.startsWith('"') || /\p{Cc}/u.test(v);
  return reserved ? JSON.stringify(v) : v;
}

/** `k="v"` (quoted as `seriesName` quotes) or `k absent` (T22-004). */
export function part(labels: Labels, k: string): string {
  const v = labels[k];
  return v === undefined ? `${k} absent` : `${k}=${quoted(v)}`;
}

/** The subsets of `items` by size 1…n, each size in lexicographic order, until `found` is true. */
function firstSubset(
  items: readonly string[],
  found: (s: readonly string[]) => boolean,
): readonly string[] | null {
  const pick: string[] = [];
  const walk = (from: number, size: number): boolean => {
    if (pick.length === size) return found(pick);
    for (let i = from; i <= items.length - (size - pick.length); i++) {
      pick.push(items[i] ?? '');
      if (walk(i + 1, size)) return true;
      pick.pop();
    }
    return false;
  };
  for (let size = 1; size <= items.length; size++) if (walk(0, size)) return pick;
  return null;
}

/**
 * The label keys that tell `x` apart from every other member of its group (T22-004): D = the
 * sorted keys on which x differs from at least one other; the first subset of D, breadth-first,
 * whose values set x apart (D always does); D itself when |D| > 16.
 */
export function disambiguator(x: Labels, others: readonly Labels[]): readonly string[] {
  const keys = new Set<string>();
  for (const l of [x, ...others]) for (const k of Object.keys(l)) keys.add(k);
  const d = [...keys].filter((k) => others.some((o) => o[k] !== x[k])).sort(codeUnitOrder);
  if (d.length > MAX_SUBSET_KEYS) return d;
  const s = firstSubset(d, (s) => others.every((o) => s.some((k) => o[k] !== x[k])));
  return s === null ? d : [...s];
}

/**
 * Display names (T22-004, T22-005), over every row before the cap. The base is the raw value of
 * `label` when it is non-empty (quoted when it could read as a marker), else `shownSeriesName(labels)`;
 * rows that share a base get ` · ` and the parts of their distinguishing keys (`k="v"` or
 * `k absent`); names still equal, counting `aggregates`, get ` (1)`, ` (2)`, … in key order.
 * With a legend name template (`format`, #204) the base is the template rendered on the labels.
 * Aggregates are never suffixed.
 */
export function markNames(
  rows: readonly { key: string; labels: Labels; name?: string }[],
  label: string | null,
  aggregates: readonly string[] = [],
  format: string | null = null,
): string[] {
  const groups = <T>(list: readonly T[]): Map<T, number[]> => {
    const m = new Map<T, number[]>();
    list.forEach((x, i) => {
      const g = m.get(x);
      if (g === undefined) m.set(x, [i]);
      else g.push(i);
    });
    return m;
  };
  const bases = rows.map((r) => {
    // A multi-query panel's own name (#204) stands.
    if (r.name !== undefined) return r.name;
    if (format !== null) return renderLegendFormat(format, r.labels);
    const raw = label === null ? undefined : r.labels[label];
    return raw !== undefined && raw !== '' ? shownRaw(raw) : shownSeriesName(r.labels);
  });
  const names = [...bases];
  for (const [base, group] of groups(bases)) {
    if (group.length < 2) continue;
    for (const i of group) {
      const x = rows[i]?.labels ?? {};
      const others = group.filter((j) => j !== i).map((j) => rows[j]?.labels ?? {});
      const parts = disambiguator(x, others).map((k) => part(x, k));
      names[i] = parts.length === 0 ? base : `${base} · ${parts.join(' · ')}`;
    }
  }
  const reserved = new Set(aggregates);
  for (const [name, group] of groups([...names])) {
    if (group.length < 2 && !reserved.has(name)) continue;
    group
      .sort((a, b) => codeUnitOrder(rows[a]?.key ?? '', rows[b]?.key ?? ''))
      .forEach((i, n) => {
        names[i] = `${name} (${String(n + 1)})`;
      });
  }
  return names;
}

export interface CategoryResult {
  /** Sorted; every row before the cap. */
  readonly rows: CategoryRow[];
  readonly label: string | null;
  readonly duplicates: number;
  readonly conflicts: number;
  /** The baseline run's merge counts; null without a baseline run. */
  readonly baseline: { readonly duplicates: number; readonly conflicts: number } | null;
}

/** The merged series of a result and a value each (instant: the sample; range: `reducer`). */
export function reducedSeries(
  r: ExploreResult,
  reducer: Reducer,
): { series: SeriesFrame[]; values: number[]; duplicates: number; conflicts: number } {
  if (r.kind === 'scalar') {
    const s: SeriesFrame = {
      key: SCALAR_KEY,
      labels: {},
      timestamps: new Float64Array([r.scalar.timestampMs]),
      values: new Float64Array([r.scalar.value]),
    };
    return { series: [s], values: [r.scalar.value], duplicates: 0, conflicts: 0 };
  }
  if (r.kind !== 'series') return { series: [], values: [], duplicates: 0, conflicts: 0 };
  const m = mergeDuplicates(r.series, r.source);
  const values = m.series.map((s) =>
    r.source === 'instant' ? (s.values[s.values.length - 1] ?? NaN) : reduceSeries(s, reducer),
  );
  return { ...m, values };
}

/** By value (`dir` 1 ascending, −1 descending), NaN last; ties by name, then key. */
function byValue(dir: 1 | -1): (a: Mark, b: Mark) => number {
  return (a, b) => {
    const an = Number.isNaN(a.value);
    const bn = Number.isNaN(b.value);
    if (an !== bn) return an ? 1 : -1;
    if (!an && a.value !== b.value) return a.value < b.value ? -dir : dir;
    return codeUnitOrder(a.name, b.name) || codeUnitOrder(a.key, b.key);
  };
}

const SORTS: Readonly<Record<Exclude<Sort, 'none'>, (a: Mark, b: Mark) => number>> = {
  valueDesc: byValue(-1),
  valueAsc: byValue(1),
  label: (a, b) => codeUnitOrder(a.name, b.name) || codeUnitOrder(a.key, b.key),
};

/** `marks` sorted in place by `sort` (`none`: unchanged, the result's order). */
export function sortMarks<M extends Mark>(marks: M[], sort: Sort): M[] {
  if (sort !== 'none') marks.sort(SORTS[sort]);
  return marks;
}

/**
 * The categorical rows of `r` (plan §4.2): duplicates merged in `r` and `base`; one mark per key,
 * with its value, name, state (`stateOf`) and the base run's value for the same key (else null);
 * sorted by `o.sort` (`none`: the result's order). A scalar is one row keyed `SCALAR_KEY`.
 */
export function categoryRows(
  r: ExploreResult,
  base: ExploreResult | null,
  o: {
    reducer: Reducer;
    categoryBy: string;
    sort: Sort;
    thresholds: Thresholds | null;
    /** The legend name template (#204): the base names; absent = none. */
    legendFormat?: string | null;
    /** A label the effective label is never (a bar chart's `groupBy`, T22-035); absent = none. */
    exclude?: string | null;
  },
): CategoryResult {
  const cur = reducedSeries(r, o.reducer);
  const prev = base === null ? null : reducedSeries(base, o.reducer);
  const baseByKey = new Map<string, number>();
  if (prev !== null) prev.series.forEach((s, i) => baseByKey.set(s.key, prev.values[i] ?? NaN));
  const label = effectiveLabel(cur.series, o.categoryBy, o.exclude ?? null);
  const names = markNames(cur.series, label, [], o.legendFormat ?? null);
  const rows: CategoryRow[] = cur.series.map((s, i) => {
    const value = cur.values[i] ?? NaN;
    return {
      key: s.key,
      labels: s.labels,
      name: names[i] ?? '',
      value,
      state: stateOf(o.thresholds, value),
      baseline: baseByKey.get(s.key) ?? null,
      anomaly: null,
      members: null,
    };
  });
  sortMarks(rows, o.sort);
  return {
    rows,
    label,
    duplicates: cur.duplicates,
    conflicts: cur.conflicts,
    baseline: prev === null ? null : { duplicates: prev.duplicates, conflicts: prev.conflicts },
  };
}

function isNonOk(s: State | null): s is ThresholdState {
  return s === 'watch' || s === 'degraded' || s === 'failing';
}

/** The worst non-OK state of `marks` by `SEVERITY`; null when none is non-OK. */
function worstOf(marks: readonly Pick<Mark, 'state'>[]): ThresholdState | null {
  let worst: ThresholdState | null = null;
  for (const m of marks)
    if (isNonOk(m.state) && (worst === null || SEVERITY[m.state] > SEVERITY[worst]))
      worst = m.state;
  return worst;
}

/** What a cap compares and keeps by: a value and a state (a mark, or a grouped category). */
export type Cappable = Pick<Mark, 'value' | 'state'>;

export interface Capped<M extends Cappable> {
  /** In sort order. */
  readonly drawn: M[];
  readonly kept: { readonly min: boolean; readonly max: boolean; readonly worst: number };
}

const NOTHING_KEPT = Object.freeze({ min: false, max: false, worst: 0 });

/**
 * The marks drawn under `cap` (T22-006): all when they fit; none for cap ≤ 0; else, in this order,
 * the max finite row, the min finite row (the first in sort order on a tie), rows in the worst
 * non-OK state up to max(1, ⌊cap/10⌋), then the rest in sort order. Drawn rows keep the sort
 * order; `kept.worst` is the number of drawn worst-state rows. `cmp` (default: by `value`) decides
 * every max and min comparison: a grouped bar chart compares its categories' overflow-safe totals
 * (T22-035). With `problems` `all` (tiles) every non-OK row goes before the rest, the worst states first.
 */
export function capMarks<M extends Cappable>(
  sorted: readonly M[],
  cap: number,
  cmp?: (a: M, b: M) => number,
  problems: 'some' | 'all' = 'some',
): Capped<M> {
  if (sorted.length <= cap) return { drawn: [...sorted], kept: NOTHING_KEPT };
  if (cap <= 0) return { drawn: [], kept: NOTHING_KEPT };
  const compare =
    cmp ?? ((a: M, b: M): number => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  let maxAt = -1;
  let minAt = -1;
  sorted.forEach((m, i) => {
    if (!Number.isFinite(m.value)) return;
    const max = sorted[maxAt];
    const min = sorted[minAt];
    if (max === undefined || compare(m, max) > 0) maxAt = i;
    if (min === undefined || compare(m, min) < 0) minAt = i;
  });
  const chosen = new Set<number>();
  let keptMax = false;
  let keptMin = false;
  if (maxAt >= 0) {
    chosen.add(maxAt);
    keptMax = true;
  }
  if (minAt >= 0 && (chosen.has(minAt) || chosen.size < cap)) {
    chosen.add(minAt);
    keptMin = true;
  }
  const worst = worstOf(sorted);
  if (problems === 'all') {
    const bad = sorted.flatMap((m, i) =>
      isNonOk(m.state) ? [{ i, rank: SEVERITY[m.state] }] : [],
    );
    bad.sort((a, b) => b.rank - a.rank || a.i - b.i);
    for (const { i } of bad) if (chosen.size < cap) chosen.add(i);
  } else if (worst !== null) {
    const limit = Math.max(1, Math.floor(cap / 10));
    let added = 0;
    for (let i = 0; i < sorted.length && added < limit && chosen.size < cap; i++) {
      if (sorted[i]?.state !== worst || chosen.has(i)) continue;
      chosen.add(i);
      added += 1;
    }
  }
  for (let i = 0; i < sorted.length && chosen.size < cap; i++) chosen.add(i);
  const drawn = sorted.filter((_, i) => chosen.has(i));
  const keptWorst = worst === null ? 0 : drawn.filter((m) => m.state === worst).length;
  return { drawn, kept: { min: keptMin, max: keptMax, worst: keptWorst } };
}

/** The keys a drawn row stands for: its own, and its members' (an aggregate). */
function drawnKeys(drawn: readonly Mark[]): Set<string> {
  const keys = new Set<string>();
  for (const m of drawn) {
    keys.add(m.key);
    const members = 'members' in m ? (m as CategoryRow).members : null;
    if (members !== null) for (const x of members) keys.add(x.key);
  }
  return keys;
}

/**
 * The frame's coverage (T22-006): the pre-cap total, what was drawn and kept, the worst state over
 * all rows (null when none is non-OK) and the number of rows in it that are not drawn.
 */
export function categoryCoverage(a: {
  all: readonly Mark[];
  capped: Capped<Mark>;
  query: Completeness;
  baseline: Completeness | null;
  outside: number;
  duplicates: number;
  conflicts: number;
}): Coverage {
  const worst = worstOf(a.all);
  const shown = drawnKeys(a.capped.drawn);
  const omittedWorst =
    worst === null ? 0 : a.all.filter((m) => m.state === worst && !shown.has(m.key)).length;
  return {
    total: a.all.length,
    drawn: a.capped.drawn.length,
    keptMin: a.capped.kept.min,
    keptMax: a.capped.kept.max,
    keptWorst: a.capped.kept.worst,
    omittedWorst,
    worstState: worst,
    outside: a.outside,
    duplicates: a.duplicates,
    conflicts: a.conflicts,
    query: a.query,
    baseline: a.baseline,
  };
}

const clocks = new Map<string, Intl.DateTimeFormat>();

/** `HH:mm:ss` in `tz`. */
export function clockText(ms: number, tz: string): string {
  let f = clocks.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZone: tz,
    });
    clocks.set(tz, f);
  }
  return f.format(ms);
}

/** The leading part of the list widgets (T24-024, T24-033), or null. */
function unknownText(u: Coverage['unknown']): string | null {
  if (u === undefined) return null;
  switch (u.reason) {
    case 'oldServer':
      return t('coverage.unknown');
    case 'tagsStale':
      return t(u.count === 1 ? 'coverage.tagsStaleOne' : 'coverage.tagsStale', {
        n: count(u.count),
      });
    case 'paged':
      return t('coverage.paged', { n: count(u.pages) });
  }
}

/**
 * The geomap parts (T22-006, T24 §4.11), in order with zeros omitted: `k not placed`,
 * `k ambiguous`, `locations unavailable`, `k outside the map`, and
 * `k without a usable value (a missing, b infinite, c out of range)`.
 */
function geoParts(g: Coverage['geo']): string[] {
  if (g === undefined) return [];
  const parts: string[] = [];
  if (g.notPlaced > 0) parts.push(t('coverage.geo.notPlaced', { n: count(g.notPlaced) }));
  if (g.ambiguous > 0) parts.push(t('coverage.geo.ambiguous', { n: count(g.ambiguous) }));
  if (g.locationsUnavailable > 0) parts.push(t('coverage.geo.locationsUnavailable'));
  if (g.outsideMap > 0) parts.push(t('coverage.geo.outsideMap', { n: count(g.outsideMap) }));
  const unusable = g.noValue + g.infinite + g.outOfRange;
  if (unusable > 0) {
    const why: string[] = [];
    if (g.noValue > 0) why.push(t('coverage.geo.missing', { n: count(g.noValue) }));
    if (g.infinite > 0) why.push(t('coverage.geo.infinite', { n: count(g.infinite) }));
    if (g.outOfRange > 0) why.push(t('coverage.geo.outOfRange', { n: count(g.outOfRange) }));
    parts.push(t('coverage.geo.noValue', { n: count(unusable), parts: why.join(', ') }));
  }
  return parts;
}

/**
 * The map area parts (T22-006, T24-098), after every other part, zeros omitted:
 * `k outside the map area`, `k without a location`, `map area not applied to k (locations
 * unavailable)`.
 */
function areaParts(a: Coverage['area']): string[] {
  if (a === undefined) return [];
  const parts: string[] = [];
  if (a.outside > 0) parts.push(t('coverage.area.outside', { n: count(a.outside) }));
  if (a.unlocated > 0) parts.push(t('coverage.area.unlocated', { n: count(a.unlocated) }));
  if (a.unapplied > 0) parts.push(t('coverage.area.unapplied', { n: count(a.unapplied) }));
  return parts;
}

/**
 * The cap text (T22-006 (4)): `showing X of N` (a grouped bar chart's category cap: `… categories`),
 * `; kept …` and `; J <state> not shown`.
 */
function capText(c: CapCounts, noun: 'categories' | null = null): string {
  const counts = { x: count(c.drawn), n: count(c.total) };
  let text = t(noun === null ? 'coverage.showing' : 'coverage.showingCategories', counts);
  const kept: string[] = [];
  if (c.keptMin) kept.push('min');
  if (c.keptMax) kept.push('max');
  if (c.keptWorst > 0 && c.worstState !== null) kept.push(`${count(c.keptWorst)} ${c.worstState}`);
  if (kept.length > 0) text += t('coverage.kept', { list: kept.join(', ') });
  if (c.omittedWorst > 0 && c.worstState !== null) {
    text += t('coverage.notShown', { n: count(c.omittedWorst), state: c.worstState });
  }
  return text;
}

/**
 * The VIZ-027 meter text (T22-006): the applicable parts joined by ` · `, or `100 %` with none —
 * the list widgets' leading part, `truncated`, `limited (N warnings)`, the geomap counts, the
 * baseline run's
 * truncation or warnings, the cap text, the values outside the fixed range, the duplicate merge,
 * and the list widgets' `stale (HH:mm:ss)` in `timeZone` (default the browser's). Counts are en-GB
 * grouped.
 */
export function coverageText(c: Coverage, timeZone: string = browserTimeZone()): string {
  const parts: string[] = [];
  const unknown = unknownText(c.unknown);
  if (unknown !== null) parts.push(unknown);
  if (c.query.truncated) parts.push(t('coverage.truncated'));
  const w = c.query.warnings.length;
  if (w > 0) parts.push(t(w === 1 ? 'coverage.limitedOne' : 'coverage.limited', { n: count(w) }));
  parts.push(...geoParts(c.geo));
  const b = c.baseline;
  if (b !== null && b.truncated) parts.push(t('coverage.baselineTruncated'));
  else if (b !== null && b.warnings.length > 0) {
    const bw = b.warnings.length;
    parts.push(
      t(bw === 1 ? 'coverage.baselineLimitedOne' : 'coverage.baselineLimited', { n: count(bw) }),
    );
  }
  // A grouped bar chart (T22-035, T22-036): its category cap, then its group cap, in place of the
  // mark-level cap (`other ±` members count as drawn).
  if (c.categories !== undefined) {
    if (c.categories.drawn < c.categories.total) parts.push(capText(c.categories, 'categories'));
    if (c.groups !== undefined) parts.push(groupCoverageText(c.groups));
  } else if (c.drawn < c.total) parts.push(capText(c));
  if (c.outside > 0) {
    parts.push(
      t(c.outside === 1 ? 'coverage.outsideOne' : 'coverage.outside', { n: count(c.outside) }),
    );
  }
  if (c.duplicates > 0) {
    let text = t('coverage.duplicates', { n: count(c.duplicates) });
    if (c.conflicts > 0) text += t('coverage.conflicts', { n: count(c.conflicts) });
    parts.push(text);
  }
  if (c.staleAtMs !== undefined && c.staleAtMs !== null) {
    parts.push(t('coverage.stale', { time: clockText(c.staleAtMs, timeZone) }));
  }
  parts.push(...areaParts(c.area));
  return parts.length === 0 ? t('coverage.complete') : parts.join(' · ');
}

/** The first finite mark with the least (`dir` 1) or the greatest (−1) value; null when none. */
function extreme(all: readonly Mark[], dir: 1 | -1): Mark | null {
  let best: Mark | null = null;
  for (const m of all)
    if (Number.isFinite(m.value) && (best === null || (m.value - best.value) * dir < 0)) best = m;
  return best;
}

/** The `tooSmall` notice (T22-006): `too small: N bars (min <name> <v>, max <name> <v>[, K <state>])`; numbers, as
 * the words of a value mapping (T28-005) have no room there. */
export function tooSmallText(all: readonly Mark[], unit: Unit, formats?: FieldFormats): string {
  const text = (m: Mark): string =>
    formatField(m.value, plainFormat(formatOf(formats, m.key, unit)));
  const parts: string[] = [];
  const min = extreme(all, 1);
  const max = extreme(all, -1);
  if (min !== null) {
    parts.push(t('category.min', { name: min.name, value: text(min) }));
  }
  if (max !== null) {
    parts.push(t('category.max', { name: max.name, value: text(max) }));
  }
  const worst = worstOf(all);
  if (worst !== null) parts.push(`${count(all.filter((m) => m.state === worst).length)} ${worst}`);
  const n = count(all.length);
  return parts.length === 0
    ? t('category.tooSmall', { n })
    : t('category.tooSmallDetail', { n, parts: parts.join(', ') });
}

/** The drawn finite values outside `range`; 0 without a range. */
export function outsideCount(drawn: readonly Mark[], range: ValueRange | null): number {
  if (range === null) return 0;
  return drawn.filter(
    (m) => Number.isFinite(m.value) && (m.value < range.min || m.value > range.max),
  ).length;
}

/**
 * The value range of `options.min`/`max` over the auto range (T22 §6.1, ADR-0022): an absent bound
 * takes its auto value, except that only `min` with min ≥ auto max gives max = min + span, and only
 * `max` with max ≤ auto min gives min = max − span (span = the auto span, or 1 when it is 0).
 */
export function resolveBounds(
  min: number | undefined,
  max: number | undefined,
  auto: ValueRange,
): ValueRange {
  const span = auto.max - auto.min || 1;
  if (min !== undefined && max !== undefined) return { min, max };
  if (min !== undefined) return { min, max: min >= auto.max ? min + span : auto.max };
  if (max !== undefined) return { min: max <= auto.min ? max - span : auto.min, max };
  return auto;
}

export type FilterPair =
  | { readonly key: string; readonly value: string }
  | { readonly reason: 'noLabel' }
  | { readonly reason: 'missing'; readonly label: string };

/** The board filter a click applies (T22-007): the effective label's pair, or why there is none. */
export function filterPair(m: Mark, label: string | null): FilterPair {
  if (label === null) return { reason: 'noLabel' };
  const value = m.labels[label];
  if (value === undefined || value === '') return { reason: 'missing', label };
  return { key: label, value };
}

/** The tooltip of a click that cannot filter (T22-007). */
export function filterBlockText(p: Exclude<FilterPair, { key: string }>): string {
  return p.reason === 'noLabel'
    ? t('category.filter.noLabel')
    : t('category.filter.missing', { label: p.label });
}

/** The baseline delta (T22-012), defined in `statDelta.ts` (the stat tile draws it too). */
export { deltaText };

/**
 * The kinds with a categorical table; I2 adds `stat`, I3 `pie`; #234 the geomap (T24 §4.14);
 * #415 the bar gauge (its rows are `vis/bargauge.ts`'s `bargaugeRows`).
 */
export type TableKind = 'barchart' | 'stat' | 'pie' | 'geomap' | 'bargauge' | 'gauge';

/**
 * The kit table's rows (T22-013; plan #216 Part 2a §3.3): the columns, then one row per item with
 * its key, whether it is drawn (shown) and its cells. `PanelRows` and the list widgets' tables are
 * table views.
 */
export interface TableView {
  readonly columns: readonly string[];
  readonly rows: readonly {
    readonly key: string;
    readonly drawn: boolean;
    readonly cells: readonly string[];
    /** The CSV's cells when they differ from the shown ones (raw numbers, T21-013); absent = `cells`. */
    readonly csv?: readonly string[];
  }[];
}

export interface PanelRows extends TableView {
  readonly rows: readonly {
    /** The mark's key. */
    readonly key: string;
    readonly mark: Mark;
    readonly drawn: boolean;
    readonly shownAs: string;
    readonly cells: readonly string[];
    readonly csv?: readonly string[];
  }[];
}

/** The table and CSV columns of each kind (T22-013; the geomap's, T24 §4.14). */
export const TABLE_COLUMNS: Readonly<Record<TableKind, readonly string[]>> = Object.freeze({
  barchart: Object.freeze(['name', 'value', 'baseline', 'state', 'drawn', 'shown as']),
  stat: Object.freeze(['name', 'value', 'baseline', 'delta', 'state', 'drawn', 'shown as']),
  pie: Object.freeze(['name', 'value', 'percent', 'state', 'drawn', 'shown as']),
  bargauge: Object.freeze(['name', 'value', 'min', 'max', 'state', 'drawn']),
  // The gauge and the bullet (T22-034, #431).
  gauge: Object.freeze([
    'name',
    'value',
    'target',
    'min',
    'max',
    'state',
    'baseline',
    'delta',
    'drawn',
  ]),
  geomap: Object.freeze([
    'name',
    'key',
    'value',
    'value_status',
    'state',
    'location_status',
    'location_detail',
    'source',
    'code',
    'provider',
    'place',
    'lat',
    'lon',
    'group',
    'group_member',
    'draw_status',
  ]),
});

export const numberCell = (v: number | null): string =>
  v === null || Number.isNaN(v) ? '' : String(v);

/**
 * A row's cells of `raw`, whose numbers are as they are. Where the panel's marks have formats of their own
 * (#565) the view shows them as the marks do, and only the CSV keeps the numbers: a mixed column of
 * bytes and percents would not say which is which.
 */
export function rowCells(
  raw: readonly (string | number | null)[],
  format: ((v: number, column: number) => string) | null,
): { readonly cells: readonly string[]; readonly csv?: readonly string[] } {
  const plain = raw.map((c) => (typeof c === 'string' ? c : numberCell(c)));
  if (format === null) return { cells: plain };
  return {
    cells: raw.map((c, i) => (typeof c === 'number' ? format(c, i) : (plain[i] ?? ''))),
    csv: plain,
  };
}

/**
 * The table view's rows (T22-013): one per mark of `all` (real marks only), in order. `drawn` may
 * hold aggregates; a member of a drawn aggregate is drawn and shown as the aggregate's name, a
 * drawn key as its own name; any other row is not drawn and `shown as` is empty. The cells hold
 * numbers as `String(v)` (NaN or null empty) and states by name; with `formats` (`rowCells`) in the marks' units and
 * decimals, and what a mapping makes of them in a column of its own (`withTexts`).
 */
export function panelRows(
  // The geomap's rows are `vis/geo/rows.ts`'s (`geoTable`), the bar gauge's `bargaugeRows`.
  kind: 'barchart' | 'stat' | 'pie',
  all: readonly Mark[],
  drawn: readonly (CategoryRow | StatTile)[],
  unit: Unit,
  formats?: FieldFormats,
): PanelRows {
  const shownAs = new Map<string, string>();
  for (const d of drawn) {
    const members = 'members' in d ? d.members : null;
    if (members === null) shownAs.set(d.key, d.name);
    else for (const m of members) shownAs.set(m.key, d.name);
  }
  // A pie lists each part's percent of the whole in the baseline's place (T22 §4.3).
  // Each share is overflow-safe (`pieShare`): divided before it is multiplied. The scaling costs an
  // ulp or so, so the percent keeps 12 significant digits (90, not 90.00000000000001).
  const whole = kind === 'pie' ? pieWhole(all.map((m) => m.value)) : { max: 0, sum: 0 };
  const percent = (v: number): number =>
    whole.sum > 0 ? Number((pieShare(v, whole) * 100).toPrecision(12)) : NaN;
  const rows = all.map((mark) => {
    const as = shownAs.get(mark.key);
    return {
      key: mark.key,
      mark,
      drawn: as !== undefined,
      shownAs: as ?? '',
      ...rowCells(
        [
          mark.name,
          mark.value,
          kind === 'pie' ? percent(mark.value) : mark.baseline,
          // A stat lists its delta (T22 §4.3), unqualified: the meter says when the run is incomplete.
          ...(kind === 'stat'
            ? [deltaText(mark.value, mark.baseline, formats?.[mark.key]) ?? '']
            : []),
          mark.state ?? (kind === 'stat' && isUnjudged(mark) ? t('gauge.noThresholds') : ''),
          as === undefined ? 'no' : 'yes',
          as ?? '',
        ],
        formats === undefined
          ? null
          : (v, i) =>
              // A pie's third column is a share, in percent by its name.
              kind === 'pie' && i === 2
                ? numberCell(v)
                : formatMark(v, plainFormat(formatOf(formats, mark.key, unit)), ''),
      ),
    };
  });
  return withTexts({ columns: TABLE_COLUMNS[kind], rows }, formats);
}

/**
 * `t` with a last column `text` where any of its marks has a mapping with one (T28-005): the text in place of the
 * number, or a missing value's own. The numbers stay in their column, in the view and in the CSV.
 */
export function withTexts(t: PanelRows, formats: FieldFormats | undefined): PanelRows {
  const all = Object.values(formats ?? {});
  if (!all.some((f) => f.mappings?.some((m) => m.text !== undefined))) return t;
  return {
    columns: [...t.columns, 'text'],
    rows: t.rows.map((r) => {
      const f = formats?.[r.key];
      const { value } = r.mark;
      const text = f === undefined ? '' : Number.isFinite(value) ? mappedText(value, f) : f.noValue;
      return {
        ...r,
        cells: [...r.cells, text ?? ''],
        ...(r.csv === undefined ? {} : { csv: [...r.csv, text ?? ''] }),
      };
    }),
  };
}

/** The CSV of `t` (T22-013): the header, then every row; each cell through `csvCell`; CRLF. */
export function panelCsv(t: TableView): string {
  const line = (cells: readonly string[]): string => `${cells.map(csvCell).join(',')}\r\n`;
  return line(t.columns) + t.rows.map((r) => line(r.csv ?? r.cells)).join('');
}

/** The CSV file name: the title with `[^A-Za-z0-9-_]` as `_`, plus `.csv` (untitled: `panel.csv`). */
export function csvFileName(title: string): string {
  return title === '' ? 'panel.csv' : `${title.replace(/[^A-Za-z0-9_-]/gu, '_')}.csv`;
}

/** watch 1, degraded 2, failing 3 (`SEVERITY`); ok 0; unknown or none −1. */
function rank(s: State | null): number {
  if (s === 'ok') return 0;
  return isNonOk(s) ? SEVERITY[s] : -1;
}

/**
 * The focus mark (T22-014) among the finite marks: the worst state, else the highest value; ties
 * go to the higher value, then the lower key.
 */
export function focusOf<M extends Mark>(all: readonly M[]): M | null {
  let best: M | null = null;
  for (const m of all) {
    if (!Number.isFinite(m.value)) continue;
    if (best === null) {
      best = m;
      continue;
    }
    const d = rank(m.state) - rank(best.state);
    const higher = m.value > best.value || (m.value === best.value && m.key < best.key);
    if (d > 0 || (d === 0 && higher)) best = m;
  }
  return best;
}

/** The largest |Δ| between consecutive finite samples (the first on ties); null below 2 samples. */
export function largestChange(s: SeriesFrame): { from: number; to: number; atMs: number } | null {
  let prev: number | null = null;
  let best: { from: number; to: number; atMs: number } | null = null;
  for (let i = 0; i < s.values.length; i++) {
    const v = s.values[i] ?? NaN;
    if (!Number.isFinite(v)) continue;
    if (prev !== null && (best === null || Math.abs(v - prev) > Math.abs(best.to - best.from))) {
      best = { from: prev, to: v, atMs: s.timestamps[i] ?? NaN };
    }
    prev = v;
  }
  return best;
}

/**
 * The summary facts (T22-014) over every pre-cap mark and the merged `r`: `current` the focus
 * mark's value and name; `change` the largest step of its series (range results only); `extent`
 * the min and max finite mark values; `baselineRatio` current ÷ its baseline when both are finite,
 * the baseline is not 0 and the baseline run is complete. With no finite mark all four are null.
 */
export function summaryFacts(
  kind: Exclude<TableKind, 'geomap'>,
  title: string,
  r: ExploreResult,
  all: readonly Mark[],
  unit: Unit,
  baseline: Completeness | null,
  formats?: FieldFormats,
): SummaryFacts {
  // A stat's single tile is the only mark, so the worst-state focus is it (T22-014).
  const focus = focusOf(all);
  if (focus === null) {
    return { subject: title, current: null, change: null, extent: null, baselineRatio: null };
  }
  const format = formatOf(formats, focus.key, unit);
  let change: SummaryFacts['change'] = null;
  if (r.kind === 'series' && r.source === 'range') {
    const s = mergeDuplicates(r.series, 'range').series.find((x) => x.key === focus.key);
    const c = s === undefined ? null : largestChange(s);
    if (c !== null) {
      const from = formatField(c.from, format);
      change = { series: focus.name, from, to: formatField(c.to, format), atMs: c.atMs };
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const m of all) {
    if (!Number.isFinite(m.value)) continue;
    if (m.value < min) min = m.value;
    if (m.value > max) max = m.value;
  }
  const b = focus.baseline;
  const complete = baseline !== null && !baseline.truncated && baseline.warnings.length === 0;
  const ratio = complete && b !== null && Number.isFinite(b) && b !== 0 ? focus.value / b : null;
  return {
    subject: title,
    current: { text: formatField(focus.value, format), series: focus.name },
    change,
    extent: { min, max },
    baselineRatio: ratio,
  };
}
