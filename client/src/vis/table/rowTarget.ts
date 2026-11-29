/** A table row as an Inspector target (#414): a stub until the implementation. */
import type { TableModel } from './model';

export interface TableRowTarget {
  readonly key: string;
  readonly members: readonly string[] | null;
  readonly interval: { readonly fromMs: number; readonly toMs: number } | null;
  readonly fields: readonly { header: string; text: string; state: string | null }[];
  readonly labels: Readonly<Record<string, string>>;
}
export function tableRowTarget(
  m: TableModel,
  row: number,
  o: { panelId: string | null; title: string; stepMs: number | null; timeZone: string },
): TableRowTarget {
  void m;
  void row;
  void o;
  return { key: '', members: null, interval: null, fields: [], labels: {} };
}
