import type { PanelVis } from '../../api/types';
import type { QueryRef } from '../../boards/panelQueries';
import type { FieldInfo } from '../fields';
import type { TableModel } from './model';

export interface ColumnSource {
  readonly ref: QueryRef;
  readonly rateApplied: boolean;
}
export function columnInfos(_m: TableModel, _refs: readonly ColumnSource[]): readonly FieldInfo[] {
  return [];
}
export function withFormats(
  m: TableModel,
  _vis: Pick<PanelVis, 'kind' | 'unit' | 'fields'>,
  _refs: readonly ColumnSource[],
): TableModel {
  return m;
}
