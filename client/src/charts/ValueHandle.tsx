import type { JSX } from 'react';
import type { AxisScale, FrameSummary, ThresholdState } from '../engine/api';

export interface ValueHandleProps {
  readonly kind: 'alert' | 'display';
  readonly health: ThresholdState;
  readonly value: number;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly label: string;
  readonly text: (v: number) => string;
  readonly onLive: (v: number) => void;
  readonly onCommit: (v: number) => void;
  readonly onCancel?: () => void;
}

export function ValueHandle(p: ValueHandleProps): JSX.Element {
  return <div role="slider" aria-label={p.label} aria-valuenow={p.value} tabIndex={0} />;
}
