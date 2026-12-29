/**
 * A table row as an Inspector target (T25-002 `tableRow`, T22-026; #414): a snapshot of the row's
 * fields (their shown text, raw number, unit and state), its labels and what it selects — a series
 * row its key, a joined row its members, a time row its interval [t, t + step) with no keys.
 */
import { besideText, displayText } from './cells';
import {
  cellNumber,
  cellState,
  cellText,
  QUERY_ID,
  rowWorst,
  SERIES_ID,
  TIME_ID,
  type TableModel,
} from './model';

export type { TableRowField, TableRowTarget } from './rowTargetTypes';
import type { TableRowField, TableRowTarget } from './rowTargetTypes';

/** A string column that holds a label: not `Query`, `Series` or a time. */
const isLabel = (id: string, type: string): boolean =>
  type === 'string' && id !== QUERY_ID && id !== SERIES_ID;

export function tableRowTarget(
  m: TableModel,
  row: number,
  o: {
    readonly panelId: string | null;
    readonly title: string;
    /** The run's step: a time row's interval width (absent: 1 ms). */
    readonly stepMs: number | null;
    readonly timeZone: string;
  },
): TableRowTarget {
  const key = m.keys[row] ?? '';
  const timeRow = key.startsWith('t:');
  const fields = m.fields.map((f): TableRowField => {
    const v = f.type === 'number' || f.type === 'time' ? cellNumber(m, f.id, row) : NaN;
    return {
      id: f.id,
      header: f.header,
      text: displayText(m, f, row, o.timeZone),
      value: Number.isNaN(v) ? null : v,
      beside: besideText(f, v, o.timeZone),
      unit: f.unit,
      state: cellState(m, f.id, row),
    };
  });
  const labels: Record<string, string> = {};
  if (!timeRow) {
    for (const f of fields) {
      const def = m.fields.find((x) => x.id === f.id);
      if (def === undefined || !isLabel(f.id, def.type)) continue;
      // The label's own name and value, whatever the column shows: pivots and filters go by them.
      const value = cellText(m, f.id, row);
      if (value !== '') labels[f.id] = value;
    }
  }
  const at = timeRow ? cellNumber(m, TIME_ID, row) : NaN;
  return {
    panelId: o.panelId,
    title: o.title,
    key,
    members: m.members[row] ?? null,
    interval: Number.isNaN(at) ? null : { fromMs: at, toMs: at + (o.stepMs ?? 1) },
    fields,
    worst: rowWorst(m, row),
    labels,
  };
}
