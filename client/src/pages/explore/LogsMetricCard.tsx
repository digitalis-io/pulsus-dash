/**
 * The Result card of Explore › Logs (plan #66 Part C §3.9, §4.2; Q-C4): a LogQL metric query drawn
 * as a line chart through `<ChartFrame>`. It keeps this tenant's last series while a rerun is
 * pending (with the shimmer) or failed; the status line carries the error. The rules covering the
 * query (#647 §4.2) put their badge in a row above the chart and their alert layer on it.
 */
import { useMemo, type JSX } from 'react';
import type { ExploreAlerts } from '../../alerts/exploreAlerts';
import { ChartFrame } from '../../charts/ChartFrame';
import type { LogsResult } from '../../data/decode';
import type { View3dState } from '../../engine/api';
import { useExploreAlertModel } from '../board/AlertLayer';
import { ExploreAlertsTool, useChartAlerts } from './ExploreAlerts';
import { metricPlan, metricResult } from '../../explore/logsRun';
import { useDelayedFlag } from '../../explore/useDelayedFlag';
import { useFollowing } from '../../state/followWindow';
import { coloursOn } from '../../vis/distinctColours';
import { noDataOf } from '../../vis/noData';
import { t } from '../../i18n/t';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect } from '../../inspector/useChartInspect';
import { Card } from '../../kit/Card';
import { cx } from '../../kit/cx';
import { CompletenessNotice } from './CompletenessNotice';
import styles from './Explore.module.css';
import { NothingToDraw } from './NothingToDraw';
import { SHIMMER_DELAY_MS } from './ResultCard';

export interface LogsMetricCardProps {
  /** Explore's query: the Inspector's origin (T25 §5). */
  readonly q: string;
  /** `last.series` (§4.2): this tenant's last series answer; null before the first one. */
  readonly series: Extract<LogsResult, { kind: 'series' }> | null;
  /** state null or phase `pending`. */
  readonly fetching: boolean;
  /** `series` answers what is asked now, or a refresh of it is out (#888). */
  readonly settled: boolean;
  /** How many series, at which step. */
  readonly status: string | null;
  readonly onNarrow: () => void;
  /** The rules covering the shown query (#647); absent: none. */
  readonly alerts?: ExploreAlerts;
  /** The chart's 2D/3D view (#647: alerts are read and drawn in 2D only). */
  readonly onView3d?: (s: View3dState) => void;
}

const NO_ALERTS: ExploreAlerts = Object.freeze({ rules: [], failed: false, tenant: '' });

export function LogsMetricCard({
  q,
  series,
  fetching,
  settled,
  status,
  onNarrow,
  alerts = NO_ALERTS,
  onView3d,
}: LogsMetricCardProps): JSX.Element {
  // A refresh over a shown series stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && series !== null;
  const shimmer = useDelayedFlag(fetching && !quiet, SHIMMER_DELAY_MS);
  const plan = useMemo(() => (series === null ? null : metricPlan(series)), [series]);
  const unit = plan?.spec?.unit ?? null;
  const colours = useMemo(() => (plan?.spec == null ? undefined : coloursOn(plan.spec)), [plan]);
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title: t('explore.result.title'),
      query: q === '' ? null : { lang: 'logql', text: q },
      unit,
      ...(colours === undefined ? {} : { colours }),
    }),
    [q, unit, colours],
  );
  const inspect = useChartInspect(origin);
  // #647: the series as Explore's result (the problem series' keys), the model and its layer.
  const result = useMemo(() => (series === null ? null : metricResult(series)), [series]);
  const spec = plan?.spec ?? null;
  const line = spec?.kind === 'line' && plan?.data != null;
  const model = useExploreAlertModel(alerts.rules, unit, result, line);
  const { list, chartSpec, overlay } = useChartAlerts(model, spec, plan?.data ?? null);
  const why = result === null ? null : noDataOf('line', result);
  return (
    <Card title={t('explore.result.card')}>
      {status !== null && (
        <p role="status" className={cx(styles['statusRow'])}>
          {status}
        </p>
      )}
      {/* Mounted while the list is open too, so the tool closes it when the rules go. */}
      {(alerts.failed || alerts.rules.length > 0 || list.isOpen) && (
        <div className={cx(styles['toolbar'])}>
          <ExploreAlertsTool
            alerts={alerts}
            unit={unit}
            isOpen={list.isOpen}
            onOpenChange={list.onOpenChange}
            focusRule={list.focusRule}
          />
        </div>
      )}
      {series !== null && (
        <CompletenessNotice completeness={series.completeness} onNarrow={onNarrow} />
      )}
      <div className={cx(styles['chartHost'])} aria-busy={shimmer}>
        {shimmer && <div className={cx(styles['shimmer'])} aria-hidden="true" data-shimmer="" />}
        {why !== null && <NothingToDraw why={why} settled={settled} fetching={fetching} />}
        {why === null && plan !== null && chartSpec !== null && plan.data !== null && (
          <ChartFrame
            spec={chartSpec}
            data={plan.data}
            fetching={fetching}
            {...(overlay === undefined ? {} : { overlay })}
            {...(onView3d === undefined ? {} : { onView3d })}
            {...inspect}
          />
        )}
      </div>
    </Card>
  );
}
