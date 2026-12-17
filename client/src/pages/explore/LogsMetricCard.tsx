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
import type { FrameSummary } from '../../engine/api';
import { LINEAR } from '../../vis/axes';
import type { ExploreResult } from '../../vis/autovis';
import { AlertLayer, useExploreAlertModel } from '../board/AlertLayer';
import { ExploreAlertsTool, useAlertsList } from './ExploreAlerts';
import { metricPlan } from '../../explore/logsRun';
import { useDelayedFlag } from '../../explore/useDelayedFlag';
import { useFollowing } from '../../state/followWindow';
import { t } from '../../i18n/t';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect } from '../../inspector/useChartInspect';
import { Card } from '../../kit/Card';
import { cx } from '../../kit/cx';
import { CompletenessNotice } from './CompletenessNotice';
import styles from './Explore.module.css';
import { SHIMMER_DELAY_MS } from './ResultCard';

export interface LogsMetricCardProps {
  /** Explore's query: the Inspector's origin (T25 §5). */
  readonly q: string;
  /** `last.series` (§4.2): this tenant's last series answer; null before the first one. */
  readonly series: Extract<LogsResult, { kind: 'series' }> | null;
  /** state null or phase `pending`. */
  readonly fetching: boolean;
  readonly onNarrow: () => void;
  /** The rules covering the shown query (#647); absent: none. */
  readonly alerts?: ExploreAlerts;
}

const NO_ALERTS: ExploreAlerts = Object.freeze({ rules: [], failed: false, tenant: '' });

export function LogsMetricCard({
  q,
  series,
  fetching,
  onNarrow,
  alerts = NO_ALERTS,
}: LogsMetricCardProps): JSX.Element {
  // A refresh over a shown series stays quiet: the chart follows it (no shimmer).
  const quiet = useFollowing() && series !== null;
  const shimmer = useDelayedFlag(fetching && !quiet, SHIMMER_DELAY_MS);
  const plan = useMemo(() => (series === null ? null : metricPlan(series)), [series]);
  const unit = plan?.spec?.unit ?? null;
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title: t('explore.result.title'),
      query: q === '' ? null : { lang: 'logql', text: q },
      unit,
    }),
    [q, unit],
  );
  const inspect = useChartInspect(origin);
  // #647: the series as Explore's result (the problem series' keys), the model and its layer.
  const result = useMemo<ExploreResult | null>(
    () =>
      series === null
        ? null
        : {
            kind: 'series',
            source: 'range',
            series: series.series,
            stepMs: series.stepMs,
            completeness: series.completeness,
          },
    [series],
  );
  const spec = plan?.spec ?? null;
  const line = spec?.kind === 'line' && plan?.data != null;
  const model = useExploreAlertModel(alerts.rules, unit, result, line);
  const list = useAlertsList();
  const { onOpenRule } = list;
  const underlay = model?.underlay;
  const chartSpec = useMemo(
    () => (spec?.kind === 'line' && underlay !== undefined ? { ...spec, alerts: underlay } : spec),
    [spec, underlay],
  );
  const scale =
    spec?.kind === 'line' ? (spec.axes?.find((a) => a.side === 'left')?.scale ?? LINEAR) : LINEAR;
  const overlay = useMemo(
    () =>
      model === null
        ? undefined
        : (s: FrameSummary) => (
            <AlertLayer
              model={model}
              summary={s}
              scale={scale}
              panelId="explore"
              onOpenRule={onOpenRule}
            />
          ),
    [model, scale, onOpenRule],
  );
  return (
    <Card title={t('explore.result.card')}>
      {(alerts.failed || alerts.rules.length > 0) && (
        <div className={cx(styles['alertsRow'])}>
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
        {plan !== null && chartSpec !== null && plan.data !== null && (
          <ChartFrame
            spec={chartSpec}
            data={plan.data}
            fetching={fetching}
            {...(overlay === undefined ? {} : { overlay })}
            {...inspect}
          />
        )}
      </div>
    </Card>
  );
}
