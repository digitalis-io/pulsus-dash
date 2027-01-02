/**
 * The line under the header of a page that is older than the server (#423, T11-016): it says so once and offers to
 * reload, and never reloads by itself. With unsaved changes the browser asks first, as at any reload. Its code and its
 * texts are in the first chunk: after an update the server may no longer have this page's others.
 */
import { useSyncExternalStore } from 'react';
import { server, type ServerVersion } from '../app/serverVersion';
import { t } from '../i18n/start';
import { cx } from '../kit/cx';
import styles from './EngineModeBanner.module.css';

const reload = (): void => {
  location.reload();
};

export function UpdatedHint({
  of = server,
  onReload = reload,
}: {
  /** Tests replace both. */
  readonly of?: ServerVersion;
  readonly onReload?: () => void;
}) {
  const other = useSyncExternalStore(of.subscribe, of.isOther);
  // The status is there before its text, or a screen reader may not say it; what can be pressed is beside it.
  return (
    <div className={other ? cx(styles['banner']) : undefined}>
      <span role="status">{other && t('updated.text')}</span>{' '}
      {other && (
        <button type="button" className={cx(styles['retry'])} onClick={onReload}>
          {t('updated.reload')}
        </button>
      )}
    </div>
  );
}
