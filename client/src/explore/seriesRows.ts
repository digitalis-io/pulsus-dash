/**
 * The series table's rows (plan #63 §4.3; SRF-031 subset): one row per series in response order,
 * with its colour, mean, last, max and min (mean by #64 Part B and min by #888 for the board legend); sorting and the
 * isolation toggle. Explore and the board legend render them (`charts/SeriesTable`).
 */
import type { Labels, Mark } from '../data/frames';
import { MAX_SERIES } from '../engine/canvas2d/limits';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import type { ExploreResult } from '../vis/autovis';
import { t } from '../i18n/t';
import { seriesDisplayName } from '../vis/legendFormat';
import { SCALAR_KEY, scalarSeries } from '../vis/framePlan';
import { inOrder, METRIC, shownValues } from '../vis/labelOrder';
import { compensatedMean } from '../vis/mean';
import { settleColours } from '../vis/settleColours';

export interface SeriesRow {
  readonly key: string;
  readonly name: string;
  /** What tells it from the others, where there is little room (`shortNames`); else its name. */
  readonly short?: string;
  /** The least that tells it from the others, for a narrow row. */
  readonly brief?: string;
  readonly colourIndex: number | null;
  /** The last non-NaN value; `null` when none. */
  readonly last: number | null;
  /** The largest non-NaN value (±Inf included); `null` when none. */
  readonly max: number | null;
  /** The smallest non-NaN value (±Inf included); `null` when none. */
  readonly min: number | null;
  /** The mean of the non-NaN values (±Inf included); `null` when none or when it is NaN. */
  readonly mean: number | null;
}

export type SortColumn = 'series' | 'min' | 'mean' | 'last' | 'max';

export interface SortState {
  readonly column: SortColumn;
  readonly direction: 'ascending' | 'descending';
}

/** The rows the table shows at most: the engine's series cap. */
export const TABLE_ROWS = MAX_SERIES;

/**
 * The rows of `r`, each series named by the panel's legend name template `format` (#204), or by
 * its full label set without one; the key stays the series key. Each is in its settled colour among them
 * (ADR-0095); `drawn`: in that of its mark beside the table (T22-004).
 */
export function seriesRows(
  r: ExploreResult,
  format: string | null = null,
  drawn: readonly Pick<Mark, 'key' | 'labels' | 'colourIndex'>[] = [],
): SeriesRow[] {
  switch (r.kind) {
    case 'string':
      return [];
    case 'scalar': {
      const v = Number.isNaN(r.scalar.value) ? null : r.scalar.value;
      return [
        {
          key: SCALAR_KEY,
          name: 'scalar',
          colourIndex: seriesColourIndex(scalarSeries(r.scalar)),
          last: v,
          max: v,
          mean: v,
          min: v,
        },
      ];
    }
    case 'series': {
      const settled = settleColours(r.series);
      const given = new Map(drawn.map((m) => [m.key, seriesColourIndex(m)]));
      return r.series.map((s) => {
        let last: number | null = null;
        let max: number | null = null;
        let min: number | null = null;
        for (const v of s.values) {
          if (Number.isNaN(v)) continue;
          last = v;
          if (max === null || v > max) max = v;
          if (min === null || v < min) min = v;
        }
        // Compensated, as the server's and the reducers' mean (#549); NaN skipped, ±Inf counted.
        const m = compensatedMean(s.values, false);
        const mean = Number.isNaN(m) ? null : m;
        return {
          key: s.key,
          name: seriesDisplayName(s, format),
          colourIndex: given.get(s.key) ?? settled.get(s.key) ?? null,
          last,
          max,
          mean,
          min,
        };
      });
    }
  }
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `null` state → response order; numbers with `null` last in both directions; ties: the `lead`
 * rows first (a board panel's problem series, T27-009 (c), #526 part B), then by name, key.
 */
export function sortRows(
  rows: readonly SeriesRow[],
  s: SortState | null,
  lead?: ReadonlySet<string>,
): SeriesRow[] {
  if (s === null) return [...rows];
  const sign = s.direction === 'ascending' ? 1 : -1;
  const column = s.column;
  const primary = (a: SeriesRow, b: SeriesRow): number => {
    if (column === 'series') return sign * byCodeUnits(a.name, b.name);
    const x = a[column];
    const y = b[column];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return x === y ? 0 : sign * (x < y ? -1 : 1);
  };
  const led = (r: SeriesRow): number => (lead?.has(r.key) === true ? 0 : 1);
  return [...rows].sort(
    (a, b) =>
      primary(a, b) || led(a) - led(b) || byCodeUnits(a.name, b.name) || byCodeUnits(a.key, b.key),
  );
}

/** A new column sorts `series` ascending and the values descending; the same one flips. */
export function nextSort(current: SortState | null, column: SortColumn): SortState {
  if (current?.column === column) {
    return {
      column,
      direction: current.direction === 'ascending' ? 'descending' : 'ascending',
    };
  }
  return { column, direction: column === 'series' ? 'ascending' : 'descending' };
}

/** A click on the isolated row restores the full view; any other row isolates that row. */
export function toggleIsolation(current: string | null, key: string): string | null {
  return current === key ? null : key;
}

/**
 * `sortRows` with the problem series (`problem`, T27-009 (c)) leading their ties, each named
 * "⚠ ‹name›" (a board panel's legend and Explore's table, #647).
 */
export function problemRows(
  rows: readonly SeriesRow[],
  s: SortState | null,
  problem: readonly string[] | undefined,
): SeriesRow[] {
  const lead = new Set(problem);
  const out = sortRows(rows, s, lead);
  return lead.size === 0
    ? out
    : out.map((r) => {
        if (!lead.has(r.key)) return r;
        const short = r.short === undefined ? {} : { short: `⚠ ${r.short}` };
        const brief = r.brief === undefined ? {} : { brief: `⚠ ${r.brief}` };
        return { ...r, name: `⚠ ${r.name}`, ...short, ...brief };
      });
}

/**
 * The rows with what tells their series apart: the value of the one label that differs, or all that differ, in the order and
 * with the cuts of the tooltip's card (`inOrder`). The name stays whole for whoever asks.
 */
export function shortNames(rows: readonly SeriesRow[], r: ExploreResult): readonly SeriesRow[] {
  if (r.kind !== 'series' || r.series.length < 2) return rows;
  const values = new Map<string, Set<string>>();
  const names = new Set(r.series.flatMap((s) => Object.keys(s.labels)));
  for (const n of names) values.set(n, new Set(r.series.map((s) => s.labels[n] ?? '')));
  const differ = [...names].filter((n) => (values.get(n)?.size ?? 0) > 1);
  if (differ.length === 0) return rows;
  const all = r.series.map((s) => s.labels);
  const by = new Map(r.series.map((s) => [s.key, s.labels]));
  const shown = shownValues(all);
  const few = fewestApart(all, differ);
  const most = few.length > 1 ? BRIEF_EACH : BRIEF_ONE;
  const brief = shownValues(all, most);
  const nameOf = (n: string): string => (n === METRIC ? t('chart.tooltip.metric') : n);
  return rows.map((row) => {
    const labels = by.get(row.key);
    if (labels === undefined) return row;
    const named = (l: { readonly name: string; readonly value: string }): string =>
      differ.length === 1 ? l.value : `${nameOf(l.name)}: ${l.value}`;
    const short = inOrder(labels, differ, shown).map(named).join(', ');
    if (short === '') return row;
    const own = few.map((name) => ({ name, value: brief(name, labels[name] ?? '') || '–' }));
    const [one] = own;
    return {
      ...row,
      short,
      brief:
        own.length === 1 && one !== undefined ? named(one) : own.map((l) => l.value).join(', '),
    };
  });
}

/** The letters of a value in `brief`: of the only label, or of each of several. */
const BRIEF_ONE = 20;
const BRIEF_EACH = 12;

/** The first of `differ`, in the order in which they are named, that tell `all` apart together. */
function fewestApart(all: readonly Labels[], differ: readonly string[]): string[] {
  const names = new Map<string, boolean>();
  // Long in one of them, a label is among the last for all.
  for (const l of all)
    for (const x of inOrder(l, differ, (_, v) => v))
      names.set(x.name, x.isLong || names.get(x.name) === true);
  const order = inOrder(Object.fromEntries(differ.map((n) => [n, 'x'])), differ, (_, v) => v)
    .map((l) => l.name)
    .sort((a, b) => Number(names.get(a)) - Number(names.get(b)));
  const out: string[] = [];
  let apart = 1;
  let of = all.map(() => '');
  for (const n of order) {
    const next = of.map((k, i) => `${k}${JSON.stringify(all[i]?.[n] ?? '')}`);
    const { size } = new Set(next);
    if (size === apart) continue;
    out.push(n);
    [apart, of] = [size, next];
    if (size === all.length) break;
  }
  return out;
}
