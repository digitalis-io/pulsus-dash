import type { JSX, ReactNode } from 'react';
import type { AlertOverlaySpan, DataPanelSpec } from '../../api/types';
import type { CoreRule } from '../../alerts/core/types';
import type { ThresholdState, VisKind } from '../../engine/api';
import type { LiveSim } from './backtestLive';

export type BacktestSpan = '1d' | '7d' | '30d';
export type BoundKey = 'value' | 'low' | 'high';

export interface BacktestEdit {
  readonly id: string;
  readonly rule: CoreRule;
  readonly label: string;
  readonly handleLabel: string;
  readonly health: ThresholdState;
  readonly bounds: readonly { readonly key: BoundKey; readonly value: number }[];
  readonly chip: (key: BoundKey, v: number) => string;
  readonly onCommit: (key: BoundKey, v: number) => void;
}

export interface BacktestChartProps {
  readonly panel: DataPanelSpec;
  readonly resolved: VisKind | null;
  readonly live: LiveSim | null;
  readonly edits: readonly BacktestEdit[];
  readonly fired?: readonly AlertOverlaySpan[] | 'failed';
  readonly span: BacktestSpan;
  readonly onSpan: (s: BacktestSpan) => void;
  readonly tooMany: readonly BacktestSpan[];
  readonly notice: string | null;
  readonly truncated: boolean;
  readonly loading?: ReactNode;
}

export function BacktestChart(_p: BacktestChartProps): JSX.Element {
  return <div />;
}
