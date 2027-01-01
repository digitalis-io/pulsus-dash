/**
 * The log lines (SRF-036): the merged completeness of the pages read (in Patterns, the patterns answer's, #376) and
 * `LogStream`. While another query is read the lines before stay, dimmed; the first time grey rows stand where lines will.
 */
import { useMemo, type JSX, type ReactNode } from 'react';
import type { Api } from '../../../api/Api';
import type { EverythingNote } from '../../../explore/logs/useBegin';
import { usePhone } from '../../../explore/query/useNarrow';
import { tl } from '../../../i18n/messages.logPage';
import { t } from '../../../i18n/t';
import type { InspectOrigin } from '../../../inspector/types';
import { useChartInspect } from '../../../inspector/useChartInspect';
import { cx } from '../../../kit/cx';
import type { LogPager, LogPagerState } from '../../../logs/logPager';
import { LogStream, type LogStreamProps } from '../../../logs/LogStream';
import { patternsCompleteness, usePatternEntry } from '../../../logs/patternCache';
import type { LogsParams } from '../../../state/logsParams';
import browse from '../browse/browse.module.css';
import { Tip, useTip } from '../browse/Tip';
import { CompletenessNotice } from '../CompletenessNotice';
import styles from './LogResults.module.css';
import { LinesSkeleton } from './LogStates';

export interface LogLinesCardProps {
  /** Explore's query: the Inspector's origin (T25 §5). */
  readonly q: string;
  readonly pager: LogPager | null;
  readonly state: LogPagerState | null;
  /** These are the lines of the query before. */
  readonly old: boolean;
  /** Others are being read. */
  readonly busy: boolean;
  /** Nothing is read: it was stopped, or has failed. */
  readonly idle: boolean;
  /** What a query about everything has, and what not; null for any other. */
  readonly everything: EverythingNote | null;
  readonly params: LogsParams;
  /** Changes how the lines are shown; the address follows. */
  readonly onParams: (p: Partial<LogsParams>) => void;
  /** The patterns route (T26-041). */
  readonly patternsApi: Pick<Api, 'queryPatterns'>;
  readonly onRerun: () => void;
  readonly onNarrow: () => void;
  /** How many lines, in which order. */
  readonly status: string | null;
  /** In place of the lines when there are none. */
  readonly empty: ReactNode;
  /** Over the lines: a slow read, a stopped one. */
  readonly over: ReactNode;
}

export function LogLinesCard(p: LogLinesCardProps): JSX.Element {
  const { params, onParams, state, everything } = p;
  const { tip, on } = useTip();
  const phone = usePhone();
  // While Patterns is shown the notice is the patterns answer's (T26-049, PRF-031; #376 §4.3).
  const patterns = usePatternEntry(p.pager, params.patternBaseline);
  const patternNotice = useMemo(() => patternsCompleteness(patterns), [patterns]);
  const completeness =
    params.mode === 'patterns' && state?.phase !== 'series'
      ? patternNotice
      : (state?.completeness ?? null);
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
  const change = useMemo<Partial<LogStreamProps>>(
    () => ({
      onMinimapChange: (minimap) => {
        onParams({ minimap });
      },
      onPrettifyChange: (prettify) => {
        onParams({ prettify });
      },
      onDedupeChange: (dedupe) => {
        onParams({ dedupe });
      },
      onModeChange: (mode) => {
        onParams({ mode });
      },
      onPatternBaselineChange: (patternBaseline) => {
        onParams({ patternBaseline });
      },
    }),
    [onParams],
  );
  const waits = !p.idle && (p.pager === null || state === null || state.phase === 'pending');
  // In the row of the tools, where that is there and has room.
  const about = (
    <div className={cx(styles['about'])} {...on}>
      {everything !== null && (
        <span
          className={cx(styles['status'])}
          data-log-everything=""
          data-tip={[
            `${tl('every.head', { label: everything.label })}.`,
            everything.others ? tl('every.others', { label: everything.label }) : tl('every.hint'),
          ].join(' ')}
        >
          {tl('every.head', { label: everything.label })}
          {everything.others && `. ${tl('every.others', { label: everything.label })}`}
          {!everything.others && <span className={cx(styles['srOnly'])}>. {tl('every.hint')}</span>}
        </span>
      )}
      <Tip tip={tip} />
      {p.status !== null && (
        <span role="status" className={cx(styles['status'])}>
          {p.status}
        </span>
      )}
    </div>
  );
  return (
    <section
      className={cx(browse['tray'], styles['card'], styles['lines'])}
      data-kind="metric"
      aria-labelledby="log-lines-title"
    >
      <h2 id="log-lines-title" className={cx(styles['srOnly'])}>
        {t('explore.logs.stream.card')}
      </h2>
      {(phone || p.pager === null) && about}
      {everything?.without != null && (
        <p className={cx(styles['without'])} data-log-without="">
          {everything.without}
        </p>
      )}
      {completeness !== null && (
        <CompletenessNotice completeness={completeness} onNarrow={p.onNarrow} />
      )}
      <div
        className={cx(styles['stream'])}
        aria-busy={waits || p.busy}
        data-old={p.old ? '' : undefined}
      >
        {p.pager !== null && (
          <LogStream
            pager={p.pager}
            label={t('explore.logs.stream.label')}
            compact={phone}
            wrap={params.wrap}
            onWrapChange={(wrap) => {
              onParams({ wrap });
            }}
            minimap={params.minimap}
            prettify={params.prettify}
            dedupe={params.dedupe}
            mode={params.mode}
            patternBaseline={params.patternBaseline}
            {...change}
            patternsApi={p.patternsApi}
            onDirectionChange={(dir) => {
              onParams({ dir });
            }}
            onRerun={p.onRerun}
            {...(phone ? {} : { status: about })}
            empty={p.empty}
            {...(onInspect === undefined ? {} : { onInspect })}
          />
        )}
        {waits && params.mode === 'lines' && <LinesSkeleton />}
        {p.pager === null && waits && (
          <p role="status" className={cx(styles['srOnly'])}>
            {t('logs.loading')}
          </p>
        )}
        {p.over}
      </div>
    </section>
  );
}
