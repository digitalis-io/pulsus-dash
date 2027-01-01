/** stub */
import type { PromEdit } from '../../editor/lang/promql/edit';
import type { PromReading, Selector } from '../../editor/lang/promql/read';

export interface ConditionRow {
  readonly key: string;
  readonly label: string;
  readonly how: 'is' | 'starts' | 'ends' | 'contains' | 'matches' | 'exists' | 'hand';
  readonly values: readonly string[];
  readonly not: boolean;
  readonly canOut: boolean;
  readonly canTurn: boolean;
  readonly isList: boolean;
  readonly turn: readonly PromEdit[];
  readonly out: readonly PromEdit[];
}
export const conditionRows = (
  _r: PromReading,
  _all: readonly Selector[],
  _at: number | null,
): readonly ConditionRow[] => [];
