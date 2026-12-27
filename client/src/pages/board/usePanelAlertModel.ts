/**
 * A board panel's alert model (#526 part B §4.1): apart from `AlertLayer.tsx` so that Explore,
 * which draws the layer, does not load the board's merge for the problem series (#647).
 */
import { useMemo } from 'react';
import type { PanelRule } from '../../alerts/boardAlerts';
import { alertModel, type PanelAlertModel } from '../../alerts/overlays';
import { outcomeProblems } from '../../alerts/problemKeys';
import type { PanelOutcome } from '../../boards/panelRun';
import type { Unit } from '../../i18n/format';
import { useUnitFormat } from './AlertLayer';

/**
 * The alert model of a panel with a time axis or a bar chart (`alertModel`), memoised on its rules, unit and outcome, so a
 * 304 (the same rules object) keeps the model, the spec and the layer as they are; null without
 * rules or for another kind.
 */
export function usePanelAlertModel(
  rules: readonly PanelRule[],
  unit: Unit | null,
  outcome: PanelOutcome | null,
  drawn: boolean,
): PanelAlertModel | null {
  const fmt = useUnitFormat(unit);
  return useMemo(
    () =>
      drawn ? alertModel(rules, fmt, outcome === null ? null : outcomeProblems(outcome)) : null,
    [drawn, rules, fmt, outcome],
  );
}
