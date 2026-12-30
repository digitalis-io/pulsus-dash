/**
 * The Patterns layer of `LogStream` (T26-040, T26-041; #376 §4.1, §4.2): laid over the log list's
 * body while Patterns is shown. Showing it asks the pager's `PatternCache` for the baseline (one call
 * per pager and baseline; a remount over the same pager, such as full screen, sends nothing), and
 * shows `PatternList`, a lazy chunk, with "Loading patterns…" until it loads, and
 * a notice with Retry in its place if it fails to (#769); with a `pipeline`
 * answer the list builds the pager's loaded source (#377) from the pager and the api passed on.
 * Nothing of the patterns view is fetched or built until Patterns is first shown (T26-052).
 */
import { useCallback, useEffect, type JSX } from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline } from '../api/types';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { LoadFailed } from '../kit/LoadFailed';
import type { LogPager } from './logPager';
import { usePatternEntry } from './patternCache';
import type { PatternSort } from './patternMode';
import styles from './LogStream.module.css';

export const patternListLoader = chunkLoader(async () => (await import('./PatternList')).default);

export interface PatternLayerProps {
  readonly pager: LogPager;
  readonly api: Pick<Api, 'queryPatterns'>;
  readonly baseline: PatternBaseline;
  readonly sort: PatternSort;
  readonly fade: boolean;
  /** On a phone each pattern has rows of its own. */
  readonly compact?: boolean;
}

export function PatternLayer({
  pager,
  api,
  baseline,
  sort,
  fade,
  compact = false,
}: PatternLayerProps): JSX.Element {
  const list = useChunk(patternListLoader);
  const PatternList = list.kind === 'ready' ? list.value : null;
  const entry = usePatternEntry(pager, baseline);
  useEffect(() => {
    pager.patterns.ensure(api, baseline);
  }, [pager, api, baseline]);
  const onRetry = useCallback(() => {
    pager.patterns.retry(api, baseline);
  }, [pager, api, baseline]);
  return (
    // Focusable by code: a Retry that went leaves the focus here, before the list's tab stop.
    <div className={cx(styles['patternLayer'])} tabIndex={-1}>
      {PatternList !== null ? (
        <PatternList
          key={String(compact)}
          state={entry}
          baseline={baseline}
          sort={sort}
          onRetry={onRetry}
          fade={fade}
          compact={compact}
          pager={pager}
          api={api}
        />
      ) : list.kind === 'failed' ? (
        <LoadFailed load={list} />
      ) : (
        <p className={cx(styles['patternLoading'])}>{t('logs.patterns.loading')}</p>
      )}
    </div>
  );
}
