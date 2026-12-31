/** The series of a result with all their labels: what tells them apart, what they share, and both as text to copy. */
import { csvCell } from '../data/csv';
import { seriesName, type Labels } from '../data/frames';
import type { SeriesRow } from './seriesRows';

export interface LabelTable {
  /** The labels in which the series differ, one column each; a series alone has all of its own here. */
  readonly columns: readonly string[];
  /** The labels with one value for all, and the metric's name where it is the same. */
  readonly shared: readonly (readonly [string, string])[];
  readonly rows: readonly LabelRow[];
  /** Of several queries, which one each row is of. */
  readonly ofQuery?: (key: string) => string;
}

export interface LabelRow {
  readonly row: SeriesRow;
  readonly labels: Labels;
  /** The whole series, as a query names it. */
  readonly name: string;
}

const METRIC = '__name__';
/** The metric first, then by name. */
const byName = (a: string, b: string): number =>
  a === METRIC ? -1 : b === METRIC ? 1 : a < b ? -1 : 1;

/** `rows` in their order, with the labels of `series`; null when none of them has a label. */
export function labelTable(
  rows: readonly SeriesRow[],
  series: readonly { readonly key: string; readonly labels: Labels }[],
  ofQuery?: (key: string) => string,
): LabelTable | null {
  const by = new Map(series.map((s) => [s.key, s.labels]));
  const all = rows.flatMap((row): LabelRow[] => {
    const labels = by.get(row.key);
    return labels === undefined ? [] : [{ row, labels, name: seriesName(labels) }];
  });
  const names = [...new Set(all.flatMap((r) => Object.keys(r.labels)))].sort(byName);
  const [first] = all;
  if (first === undefined || (names.length === 0 && ofQuery === undefined)) return null;
  const isShared = (n: string): boolean =>
    all.length > 1 && all.every((r) => r.labels[n] === first.labels[n]);
  return {
    columns: names.filter((n) => !isShared(n)),
    shared: names.filter(isShared).map((n) => [n, first.labels[n] ?? '']),
    rows: all,
    ...(ofQuery === undefined ? {} : { ofQuery }),
  };
}

/** A series on each line, after the letter of its query where there are several. */
export const labelLines = (t: LabelTable): string =>
  t.rows
    .map((r) => (t.ofQuery === undefined ? r.name : `${t.ofQuery(r.row.key)} ${r.name}`))
    .join('\n');

/** Every label in a column of its own, shared ones too, then the values in full. */
export function labelCsv(t: LabelTable): string {
  const names = [...t.columns, ...t.shared.map(([n]) => n)].sort(byName);
  const value = (v: number | null): string => (v === null ? '' : String(v));
  return [
    [...(t.ofQuery === undefined ? [] : ['query']), ...names, 'last', 'mean', 'max'],
    ...t.rows.map((r) => [
      ...(t.ofQuery === undefined ? [] : [t.ofQuery(r.row.key)]),
      ...names.map((n) => csvCell(r.labels[n] ?? '')),
      value(r.row.last),
      value(r.row.mean),
      value(r.row.max),
    ]),
  ]
    .map((cells) => cells.join(','))
    .join('\n');
}
