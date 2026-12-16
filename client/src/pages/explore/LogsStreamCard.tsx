/**
 * The Log lines card of Explore › Logs (plan #66 Part C §3.9; SRF-036 subset): the merged
 * completeness of the pages read (in Patterns, the patterns answer's, #376), and `LogStream`
 * (order, wrap, the virtualised list, Show › Patterns) at a fixed height, or a loading note until
 * the pager of the current run exists.
 */
import { useMemo, type JSX } from 'react';
import { t } from '../../i18n/t';
import type { InspectOrigin } from '../../inspector/types';
import { useChartInspect } from '../../inspector/useChartInspect';
import { Card } from '../../kit/Card';
import { cx } from '../../kit/cx';
import type { Api } from '../../api/Api';
import type { PatternBaseline } from '../../api/types';
import type { DedupeMode } from '../../logs/dedupe';
import { patternsCompleteness, usePatternEntry } from '../../logs/patternCache';
import type { LogMode } from '../../logs/patternMode';
import { LogStream } from '../../logs/LogStream';
import type { LogPager, LogPagerState } from '../../logs/logPager';
import { CompletenessNotice } from './CompletenessNotice';
import styles from './Explore.module.css';

export interface LogsStreamCardProps {
  /** Explore's query: the Inspector's origin (T25 §5). */
  readonly q: string;
  readonly pager: LogPager | null;
  readonly state: LogPagerState | null;
  readonly wrap: boolean;
  readonly onWrapChange: (wrap: boolean) => void;
  /** The minimap (T26-010): `minimap=off` in the URL hides it. */
  readonly minimap: boolean;
  readonly onMinimapChange: (on: boolean) => void;
  /** Prettify JSON (T26-010): `pretty=on` in the URL. */
  readonly prettify: boolean;
  readonly onPrettifyChange: (on: boolean) => void;
  /** Dedupe (T26-025): `dedupe=` in the URL. */
  readonly dedupe: DedupeMode;
  readonly onDedupeChange: (m: DedupeMode) => void;
  /** Show (T26-051): `view=patterns` in the URL. */
  readonly mode: LogMode;
  readonly onModeChange: (m: LogMode) => void;
  /** The patterns baseline (T26-051): `baseline=` in the URL. */
  readonly patternBaseline: PatternBaseline;
  readonly onPatternBaselineChange: (b: PatternBaseline) => void;
  /** The patterns route (T26-041). */
  readonly patternsApi: Pick<Api, 'queryPatterns'>;
  readonly onDirectionChange: (d: 'backward' | 'forward') => void;
  readonly onRerun: () => void;
  readonly onNarrow: () => void;
}

export function LogsStreamCard(p: LogsStreamCardProps): JSX.Element {
  // While Patterns is shown the notice is the patterns answer's (T26-049, PRF-031; #376 §4.3).
  const patterns = usePatternEntry(p.pager, p.patternBaseline);
  const patternNotice = useMemo(() => patternsCompleteness(patterns), [patterns]);
  const completeness =
    p.mode === 'patterns' && p.state?.phase !== 'series'
      ? patternNotice
      : (p.state?.completeness ?? null);
  const q = p.q;
  const origin = useMemo<Omit<InspectOrigin, 'window'>>(
    () => ({
      surface: 'explore',
      panelId: null,
      title: t('explore.logs.stream.card'),
      query: q === '' ? null : { lang: 'logql', text: q },
      unit: null,
    }),
    [q],
  );
  const { onInspect } = useChartInspect(origin);
  return (
    <Card title={t('explore.logs.stream.card')}>
      {completeness !== null && (
        <CompletenessNotice completeness={completeness} onNarrow={p.onNarrow} />
      )}
      {p.pager !== null ? (
        <div className={cx(styles['streamHost'])}>
          <LogStream
            pager={p.pager}
            label={t('explore.logs.stream.label')}
            wrap={p.wrap}
            onWrapChange={p.onWrapChange}
            minimap={p.minimap}
            onMinimapChange={p.onMinimapChange}
            prettify={p.prettify}
            onPrettifyChange={p.onPrettifyChange}
            dedupe={p.dedupe}
            onDedupeChange={p.onDedupeChange}
            mode={p.mode}
            onModeChange={p.onModeChange}
            patternBaseline={p.patternBaseline}
            onPatternBaselineChange={p.onPatternBaselineChange}
            patternsApi={p.patternsApi}
            onDirectionChange={p.onDirectionChange}
            onRerun={p.onRerun}
            {...(onInspect === undefined ? {} : { onInspect })}
          />
        </div>
      ) : (
        <p role="status">{t('logs.loading')}</p>
      )}
    </Card>
  );
}
