/**
 * What the alert window and the promote dialog say while a create's or save's answer is not known
 * (#527 §3.5, §4.2): pending, in the watch tint, with Retry and Stop retrying; unresolved, with
 * Check alerts (the rules list filtered by the title, in a new tab, the draft kept) and Discard and
 * start over; saved but hidden, with Close. Nothing in the other phases.
 */
import type { JSX } from 'react';
import type { Submission } from '../../alerts/submission';
import { ta } from '../../alerts/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './AlertAuthoring.module.css';

export interface SubmissionNoticeProps {
  readonly phase: Submission<unknown>['phase'];
  readonly onRetry: () => void;
  readonly onStop: () => void;
  readonly onCheck: () => void;
  readonly onDiscard: () => void;
  readonly onClose: () => void;
}

/** Opens the rules list filtered by `title` in a new tab: the window and its draft stay. */
export function openRulesList(tenant: string, title: string): void {
  window.open(`/t/${tenant}/alerts/rules?q=${encodeURIComponent(title)}`, '_blank', 'noopener');
}

export function SubmissionNotice(p: SubmissionNoticeProps): JSX.Element | null {
  switch (p.phase) {
    case 'pending':
      return (
        <div
          className={cx(styles['notice'], styles['pending'], StateEncoding.watch.className)}
          role="status"
          data-submission="pending"
        >
          <p className={cx(styles['message'])}>{ta('alerts.pending.text')}</p>
          <div className={cx(styles['noticeActions'])}>
            <Button variant="primary" onPress={p.onRetry}>
              {ta('alerts.pending.retry')}
            </Button>
            <Button variant="ghost" onPress={p.onStop}>
              {ta('alerts.pending.stop')}
            </Button>
          </div>
        </div>
      );
    case 'unresolved':
      return (
        <div className={cx(styles['notice'])} role="status" data-submission="unresolved">
          <p className={cx(styles['message'])}>{ta('alerts.unresolved.text')}</p>
          <div className={cx(styles['noticeActions'])}>
            <Button onPress={p.onCheck}>{ta('alerts.unresolved.check')}</Button>
            <Button variant="ghost" onPress={p.onDiscard}>
              {ta('alerts.unresolved.discard')}
            </Button>
          </div>
        </div>
      );
    case 'savedHidden':
      return (
        <div className={cx(styles['notice'])} role="status" data-submission="savedHidden">
          <p className={cx(styles['message'])}>{ta('alerts.savedHidden')}</p>
          <div className={cx(styles['noticeActions'])}>
            <Button variant="primary" onPress={p.onClose}>
              {t('panel.close')}
            </Button>
          </div>
        </div>
      );
    default:
      return null;
  }
}
