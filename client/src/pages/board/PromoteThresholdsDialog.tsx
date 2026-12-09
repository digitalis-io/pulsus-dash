/** Promote thresholds to alerts (#527 §4.3). Stub until the implementation lands. */
import type { PanelSource } from '../../alerts/fromPanel';
import type { Clocks } from '../../alerts/submission';

export interface PromoteThresholdsDialogProps {
  readonly src: PanelSource;
  readonly tenant: string;
  readonly onClose: () => void;
  readonly clocks?: Clocks;
}

export function PromoteThresholdsDialog(_p: PromoteThresholdsDialogProps) {
  return null;
}
