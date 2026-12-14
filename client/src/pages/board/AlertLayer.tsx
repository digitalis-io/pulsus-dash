/** Stub (#526 part B, tests first). */
import type { JSX } from 'react';
import type { PanelAlertModel } from '../../alerts/overlays';
import type { AxisScale, FrameSummary } from '../../engine/api';

export function AlertLayer(_p: {
  readonly model: PanelAlertModel;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly panelId: string;
  readonly onOpenRule: (uid: string | null) => void;
}): JSX.Element {
  return <div data-alert-layer="" />;
}
