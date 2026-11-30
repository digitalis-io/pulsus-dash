/**
 * A table row as an Inspector target (T25-002 `tableRow`, T22-026; #414): a snapshot of the row's
 * fields (their shown text, raw number, unit and state), its labels and what it selects — a series
 * row its key, a joined row its members, a time row its interval [t, t + step) with no keys.
 */
import type { Labels, State } from '../../data/frames';
import type { Unit } from '../../i18n/format';
import { displayText } from './cells';
import { cellNumber, cellState, QUERY_ID, SERIES_ID, TIME_ID, type TableModel } from './model';

export interface TableRowField {
  readonly id: string;
  readonly header: string;
  readonly text: string;
  /** A number or time cell's value; null for text and empty cells. */
  readonly value: number | null;
  readonly unit: Unit | null;
  readonly state: State | null;
}

export interface TableRowTarget {
  readonly panelId: string | null;
  readonly title: string;
  readonly key: string;
  /** A joined row's series keys; null for the other rows. */
  readonly members: readonly string[] | null;
  /** A time row's interval; null for the other rows. */
  readonly interval: { readonly fromMs: number; readonly toMs: number } | null;
  readonly fields: readonly TableRowField[];
  /** The row's label cells (series and joined rows); empty for a time row. */
  readonly labels: Labels;
}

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
      unit: f.unit,
      state: cellState(m, f.id, row),
    };
  });
  const labels: Record<string, string> = {};
  if (!timeRow) {
    for (const f of fields) {
      const def = m.fields.find((x) => x.id === f.id);
      if (def !== undefined && isLabel(f.id, def.type) && f.text !== '') labels[f.header] = f.text;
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
    labels,
  };
}
