/** The functions of a query as its rows show them (T09 §4.9). */
import type { MetricKind, PromEdit } from '../../editor/lang/promql/edit';
import type { FnId } from '../../editor/lang/promql/functions';
import type { PromReading, Step } from '../../editor/lang/promql/read';

export interface Row {
  readonly step: Step;
  readonly fn: FnId | null;
  readonly twins: readonly number[];
  readonly sides: readonly ('left' | 'right')[];
  readonly unit?: 'second' | 'minute' | 'hour';
  readonly limit?: string;
  readonly isWhole: boolean;
  readonly parts: readonly number[];
}

export const viewOf = (
  _r: PromReading,
  _typeOf: (metric: string) => MetricKind,
): readonly Row[] => [];
export const isCompared = (_rows: readonly Row[]): boolean => false;
export const takenOut = (_r: PromReading, _row: Row): readonly PromEdit[] => [];
