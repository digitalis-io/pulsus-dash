/**
 * The notice in place of a view that failed to load (#769), with Retry and, where the view was
 * opened, Close. Retry stays, and keeps the focus, until its answer is in; each failure is announced.
 * After a second failure the notice also says that a reload may help, as a release removes the files
 * of the one before, and that it loses the unsaved changes if there are any; Retry stays beside it.
 * When the notice goes with the focus in it and the view that comes takes none, the focus goes to
 * the nearest element around that can have it.
 */
import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import { t } from '../i18n/start';
import { useAnyUnsaved } from '../state/unsaved';
import { Button } from './Button';
import { cx } from './cx';
import styles from './LoadFailed.module.css';

/** A failed load, as `useChunk` gives it. */
export interface FailedLoad {
  /** A retry is under way. */
  readonly busy: boolean;
  /** A retry has failed too. */
  readonly again: boolean;
  readonly retry: () => void;
}

export interface LoadFailedProps {
  readonly load: FailedLoad;
  /** Omitted: "This couldn't be loaded…", with no word of what it is. */
  readonly children?: ReactNode;
  readonly onClose?: () => void;
}

export function LoadFailed({ load, children, onClose }: LoadFailedProps): JSX.Element {
  const { busy, again, retry } = load;
  const unsaved = useAnyUnsaved();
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
    <div ref={root} className={cx(styles['notice'])} data-load-failed="" aria-busy={busy}>
      {busy ? (
        <p role="status">{t('panel.loading')}</p>
      ) : (
        <div role="alert">
          <p>{children ?? t('lazy.failed')}</p>
          {again && <p>{t(unsaved ? 'lazy.againUnsaved' : 'lazy.again')}</p>}
        </div>
      )}
      <div className={cx(styles['actions'])}>
        <Button
          onPress={() => {
            if (!busy) retry();
          }}
        >
          {t('lazy.retry')}
        </Button>
        {again && (
          <Button
            onPress={() => {
              location.reload();
            }}
          >
            {t('lazy.reload')}
          </Button>
        )}
        {onClose !== undefined && <Button onPress={onClose}>{t('lazy.close')}</Button>}
      </div>
    </div>
  );
}
