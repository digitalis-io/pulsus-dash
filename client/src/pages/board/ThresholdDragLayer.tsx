import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import type { AxisScale, FrameSummary } from '../../engine/api';

export interface ThresholdDragLayerProps {
  readonly panel: DataPanelSpec;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly editing: boolean;
}

export function ThresholdDragLayer(_p: ThresholdDragLayerProps): JSX.Element | null {
  return null;
}
