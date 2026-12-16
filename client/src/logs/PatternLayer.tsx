/**
 * The Patterns layer of `LogStream` (T26-040, T26-041; #376 §4.1, §4.2): laid over the log list's
 * body while Patterns is shown. Showing it asks the pager's `PatternCache` for the baseline (one call
 * per pager and baseline; a remount over the same pager, such as full screen, sends nothing), and
 * shows `PatternList`, a lazy chunk, with "Loading patterns…" until it loads; with a `pipeline`
 * answer the list builds the pager's loaded source (#377) from the pager and the api passed on.
 * Nothing of the patterns view is fetched or built until Patterns is first shown (T26-052).
 */
import { lazy, Suspense, useCallback, useEffect, type JSX } from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline } from '../api/types';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import type { LogPager } from './logPager';
import { usePatternEntry } from './patternCache';
import type { PatternSort } from './patternMode';
import styles from './LogStream.module.css';

const PatternList = lazy(() => import('./PatternList'));

export interface PatternLayerProps {
  readonly pager: LogPager;
  readonly api: Pick<Api, 'queryPatterns'>;
  readonly baseline: PatternBaseline;
  readonly sort: PatternSort;
  readonly fade: boolean;
}

export function PatternLayer({ pager, api, baseline, sort, fade }: PatternLayerProps): JSX.Element {
  const entry = usePatternEntry(pager, baseline);
  useEffect(() => {
    pager.patterns.ensure(api, baseline);
  }, [pager, api, baseline]);
  const onRetry = useCallback(() => {
    pager.patterns.retry(api, baseline);
  }, [pager, api, baseline]);
  return (
    <div className={cx(styles['patternLayer'])}>
      <Suspense
        fallback={<p className={cx(styles['patternLoading'])}>{t('logs.patterns.loading')}</p>}
      >
        <PatternList
          state={entry}
          baseline={baseline}
          sort={sort}
          onRetry={onRetry}
          fade={fade}
          pager={pager}
          api={api}
        />
      </Suspense>
    </div>
  );
}
