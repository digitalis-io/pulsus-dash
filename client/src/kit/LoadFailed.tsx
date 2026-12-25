/**
 * The notice in place of a view that failed to load (#769), with Retry and, where the view was
 * opened, Close. Retry stays, and keeps the focus, until its answer is in; each failure is announced.
 * When the notice goes with the focus in it and the view that comes takes none, the focus goes to
 * the nearest element around that can have it.
 */
import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { t } from '../i18n/t';
import { Button } from './Button';
import { cx } from './cx';
import styles from './LoadFailed.module.css';

export interface LoadFailedProps {
  /** Omitted: "This couldn't be loaded…", with no word of what it is. */
  readonly children?: ReactNode;
  /** A retry is under way. */
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onClose?: () => void;
}

export function LoadFailed({ children, busy, onRetry, onClose }: LoadFailedProps): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const around = el?.parentElement?.closest<HTMLElement>('[tabindex]');
    return () => {
      if (el?.contains(document.activeElement) !== true) return;
      // After the view's own first focus.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) around?.focus();
      });
    };
  }, []);
  return (
    <div ref={root} className={cx(styles['notice'])} aria-busy={busy}>
      {busy ? (
        <p role="status">{t('panel.loading')}</p>
      ) : (
        <p role="alert">{children ?? t('lazy.failed')}</p>
      )}
      <div className={cx(styles['actions'])}>
        <Button
          onPress={() => {
            if (!busy) onRetry();
          }}
        >
          {t('lazy.retry')}
        </Button>
        {onClose !== undefined && <Button onPress={onClose}>{t('lazy.close')}</Button>}
      </div>
    </div>
  );
}
