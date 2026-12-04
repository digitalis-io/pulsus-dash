/** The panel header's alert badge (ALR-091, #526 §4.4). */
import type { PanelRule } from '../../alerts/boardAlerts';

export function PanelAlertBadge(_props: {
  readonly rules: readonly PanelRule[];
  readonly onPress: () => void;
}) {
  return null;
}
