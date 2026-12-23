/**
 * What a backtest says instead of its figures (#673, #814): the notice, the requests answered so
 * far while it reads, and Retry after a failure. Shared by the backtest's chart and the Re-sync
 * cards.
 */
import { useSyncExternalStore, type JSX } from 'react';
import type { Progress } from '../../alerts/backtest';
import { ta } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import styles from './Backtest.module.css';

export interface BacktestNoticeProps {
  /** The text; null: nothing shows. */
  readonly notice: string | null;
  /** How many of its requests are answered, while it reads. */
  readonly progress?: Progress | null;
  /** Retry of a failed read. */
  readonly onRetry?: (() => void) | null;
}

export function BacktestNotice(p: BacktestNoticeProps): JSX.Element | null {
  if (p.notice === null) return null;
  return (
    <div className={cx(styles['noticeRow'])}>
      <p className={cx(styles['notice'])} role="status">
        {p.notice}
      </p>
      {p.onRetry !== undefined && p.onRetry !== null ? (
        <Button variant="ghost" onPress={p.onRetry}>
          {ta('alerts.backtest.retry')}
        </Button>
      ) : (
        p.progress !== undefined && p.progress !== null && <Count of={p.progress} />
      )}
    </div>
  );
}

/** "12 of 29" beside the notice: outside its live region, which would read every count. */
function Count({ of }: { readonly of: Progress }): JSX.Element | null {
  const c = useSyncExternalStore(of.subscribe, of.counts);
  if (c === null || c.done >= c.total) return null;
  return (
    <span className={cx(styles['count'])} data-backtest-count="">
      {ta('alerts.backtest.count', { done: c.done, total: c.total })}
    </span>
  );
}
