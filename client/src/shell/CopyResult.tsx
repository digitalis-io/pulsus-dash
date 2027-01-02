/** What came of copying a link: a line of text, and the link itself, selected, to copy by hand. */
import { useEffect, useRef, type JSX } from 'react';
import { t } from '../i18n/start';
import { cx } from '../kit/cx';
import styles from './ShareLinkControls.module.css';
import type { CopyLink } from './useCopyLink';

/** A fragment: its parent lays the rows out. */
export function CopyResult({ status, byHand }: Pick<CopyLink, 'status' | 'byHand'>): JSX.Element {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (byHand === null) return;
    field.current?.focus();
    field.current?.select();
  }, [byHand]);
  return (
    <>
      <p role="status" className={cx(styles['status'])}>
        {
          {
            idle: '',
            copied: t('time.linkCopied'),
            failed: t('time.copyFailed'),
            tooLong: t('time.linkTooLong'),
          }[status]
        }
      </p>
      {byHand !== null && (
        <label className={cx(styles['fallback'])}>
          <span className={cx(styles['fallbackLabel'])}>{t('time.shareLink')}</span>
          <input ref={field} readOnly value={byHand} className={cx(styles['fallbackInput'])} />
        </label>
      )}
    </>
  );
}
