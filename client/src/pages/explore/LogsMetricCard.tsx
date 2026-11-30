/**
 * The Result card of Explore › Logs (plan #66 Part C §3.9, §4.2; Q-C4): a LogQL metric query drawn
 * as a line chart through `<ChartFrame>`. It keeps this tenant's last series while a rerun is
 * pending (with the shimmer) or failed; the status line carries the error.
 */
import { useMemo, type JSX } from 'react';
import { ChartFrame } from '../../charts/ChartFrame';
import type { LogsResult } from '../../data/decode';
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
}

export function LogsMetricCard({
  q,
  series,
  fetching,
  onNarrow,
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
  return (
    <Card title={t('explore.result.card')}>
      {series !== null && (
        <CompletenessNotice completeness={series.completeness} onNarrow={onNarrow} />
      )}
      <div className={cx(styles['chartHost'])} aria-busy={shimmer}>
        {shimmer && <div className={cx(styles['shimmer'])} aria-hidden="true" data-shimmer="" />}
        {plan !== null && plan.spec !== null && plan.data !== null && (
          <ChartFrame spec={plan.spec} data={plan.data} fetching={fetching} {...inspect} />
        )}
      </div>
    </Card>
  );
}
