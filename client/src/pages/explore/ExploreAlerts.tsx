/**
 * Explore's alert tool (#647 §4.2; ALR-040): the badge of the rules covering the shown query (the
 * board's `PanelAlertBadge`), and the board's list it opens in its Explore form (`BoardAlerts.
 * explore`): per rule its state, title, severity and condition chip, "Matches ref B" when the query
 * matched a ref other than A, the note of a threshold on another query, and Open rule. Explore
 * holds no link, so there is no Edit, Detach or Re-sync. A failed read shows the "Alerts
 * unavailable" chip instead (fail closed). The chart's alert layer opens the list at a rule
 * (`useAlertsList`, `useChartAlerts`), whose row takes focus; closing the list returns focus to its
 * opener.
 */
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  BoardAlertsContext,
  NO_BOARD_ALERTS,
  useAlertsList,
  type BoardAlerts,
} from '../../alerts/boardAlerts';
import { EXPLORE_PANEL, type ExploreAlerts } from '../../alerts/exploreAlerts';
import { alertedSpec, sumsOf, type PanelAlertModel } from '../../alerts/overlays';
import type { PressClaim } from '../../charts/ChartFrame';
import type { FrameData, FrameSummary, View3dState, VisSpec } from '../../engine/api';
import { LINEAR } from '../../vis/axes';
import { AlertLayer } from '../board/AlertLayer';
import { ta } from '../../alerts/t';
import { formatValue, type Unit } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { PanelAlertBadge } from '../board/PanelAlertBadge';
import { PanelAlertsList } from '../board/PanelAlerts';
import listStyles from '../board/PanelAlerts.module.css';
import styles from './Explore.module.css';

/**
 * Whether the chart shows its 2D view, and its `onView3d` (T16-035: alerts are a 2D chart's;
 * the 3D view and its morph read and show none, #647).
 */
export function useFlat(): readonly [boolean, (s: View3dState) => void] {
  const [flat, setFlat] = useState(true);
  return [
    flat,
    (s) => {
      setFlat(s.view === '2d' && s.p === 0);
    },
  ] as const;
}

/**
 * A chart's alerts (#647): its spec with what its kind draws of the model (`alertedSpec`), the model's
 * `AlertLayer` as `ChartFrame`'s overlay (panel `explore`), and the list the layer opens.
 */
export function useChartAlerts(
  model: PanelAlertModel | null,
  spec: VisSpec | null,
  data: FrameData | null,
): {
  readonly list: ReturnType<typeof useAlertsList>;
  readonly chartSpec: VisSpec | null;
  readonly overlay: ((s: FrameSummary, claim: PressClaim) => ReactNode) | undefined;
} {
  const list = useAlertsList();
  const { onOpenRule } = list;
  const sums = spec !== null && sumsOf(spec, data);
  const chartSpec = useMemo(
    () => (spec === null ? null : alertedSpec(spec, model?.underlay, sums)),
    [spec, model, sums],
  );
  const scale =
    spec?.kind === 'line' ? (spec.axes?.find((a) => a.side === 'left')?.scale ?? LINEAR) : LINEAR;
  const overlay = useMemo(
    () =>
      model === null
        ? undefined
        : (s: FrameSummary, claim: PressClaim) => (
            <AlertLayer
              model={model}
              summary={s}
              scale={scale}
              axis={sums || s.binned?.by === 'sum' ? null : 'y'}
              panelId="explore"
              onOpenRule={onOpenRule}
              claimRef={claim}
            />
          ),
    [model, scale, sums, onOpenRule],
  );
  return { list, chartSpec, overlay };
}

/**
 * The Result toolbar's alert tool: the badge and the list anchored by it (the board's, in its
 * Explore form: "Alerts on this query", rows with the matched refs, the note and Open rule); the
 * "Alerts unavailable" chip after a failed read; nothing without rules.
 */
export function ExploreAlertsTool(p: {
  readonly alerts: ExploreAlerts;
  readonly unit: Unit | null;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly focusRule: string | null;
}): JSX.Element | null {
  const { alerts, unit, isOpen, onOpenChange, focusRule } = p;
  const anchor = useRef<HTMLSpanElement>(null);
  const { rules, failed, tenant } = alerts;
  const ctx = useMemo(
    (): BoardAlerts => ({
      ...NO_BOARD_ALERTS,
      byPanel: new Map([[EXPLORE_PANEL, rules]]),
      tenant,
      formats: new Map([[EXPLORE_PANEL, (v: number) => formatValue(v, unit ?? { kind: 'none' })]]),
      explore: true,
    }),
    [rules, tenant, unit],
  );
  // The rules went (a failed read, another query): an open list closes with them.
  const none = rules.length === 0;
  useEffect(() => {
    if (none && isOpen) onOpenChange(false);
  }, [none, isOpen, onOpenChange]);
  if (failed) {
    return (
      <span
        className={cx(styles['badge'], styles['alertsUnavailable'])}
        role="status"
        aria-label={ta('alerts.overlay.unavailable')}
        title={ta('alerts.explore.unavailableHint')}
      >
        {ta('alerts.overlay.unavailable')}
      </span>
    );
  }
  if (none) return null;
  return (
    <BoardAlertsContext.Provider value={ctx}>
      <span ref={anchor} className={cx(listStyles['anchor'])}>
        <PanelAlertBadge
          rules={rules}
          onPress={() => {
            onOpenChange(true);
          }}
        />
        {isOpen && (
          <PanelAlertsList
            panelId={EXPLORE_PANEL}
            title=""
            label={ta('alerts.explore.list')}
            rules={rules}
            isOpen
            onOpenChange={onOpenChange}
            triggerRef={anchor}
            focusRule={focusRule}
          />
        )}
      </span>
    </BoardAlertsContext.Provider>
  );
}
