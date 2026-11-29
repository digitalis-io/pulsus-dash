/**
 * A table's copy and export (T22-026; #414): the rows of the view (the filtered rows, in shown
 * order) and the visible columns, as raw values. TSV for `Copy as TSV` and Ctrl/Cmd+C (a tab or
 * line break inside a value becomes a space); CSV for `Export CSV` through T22-013's `csvCell`.
 * Markdown and Parquet are #418's.
 */
import { csvCell } from '../../data/csv';
import { rawText } from './cells';
import type { TableField, TableModel } from './model';

/** The header row and the rows' raw texts. */
function matrix(
  m: TableModel,
  fields: readonly TableField[],
  rows: Iterable<number>,
  tz: string,
): string[][] {
  const out = [fields.map((f) => f.header)];
  for (const r of rows) out.push(fields.map((f) => rawText(m, f, r, tz)));
  return out;
}

const tsvCell = (s: string): string => s.replace(/[\t\r\n]+/g, ' ');

export function tableTsv(
  m: TableModel,
  fields: readonly TableField[],
  rows: Iterable<number>,
  tz: string,
): string {
  return matrix(m, fields, rows, tz)
    .map((r) => r.map(tsvCell).join('\t'))
    .join('\n');
}

export function tableCsv(
  m: TableModel,
  fields: readonly TableField[],
  rows: Iterable<number>,
  tz: string,
): string {
  return `${matrix(m, fields, rows, tz)
    .map((r) => r.map(csvCell).join(','))
    .join('\r\n')}\r\n`;
}
