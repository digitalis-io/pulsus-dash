/**
 * Explore's alert tool (#647 §4.2; ALR-040): not yet.
 */
import type { JSX } from 'react';
import type { ExploreAlerts } from '../../alerts/exploreAlerts';
import type { Unit } from '../../i18n/format';

export function ExploreAlertsTool(_p: {
  readonly alerts: ExploreAlerts;
  readonly unit: Unit | null;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly focusRule: string | null;
}): JSX.Element | null {
  return null;
}
