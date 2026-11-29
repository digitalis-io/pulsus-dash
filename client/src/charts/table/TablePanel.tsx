/** The table panel (#414): a stub until the implementation. */
import type { JSX } from 'react';
import type { Selection } from '../../inspector/types';
import type { TableModel } from '../../vis/table/model';
import type { TableState } from '../../vis/table/tableState';

export interface TablePanelProps {
  readonly model: TableModel;
  readonly state: TableState;
  readonly onState: (s: TableState) => void;
  readonly title: string;
  readonly panelId: string | null;
  readonly timeZone: string;
  readonly selection: Selection | null;
  readonly onPick?: (row: number, source: 'pointer' | 'keyboard', el: HTMLElement) => void;
  readonly onSelectRows?: (rows: readonly number[]) => void;
}
export function TablePanel(p: TablePanelProps): JSX.Element {
  return <div role="grid" aria-label={p.title} />;
}
