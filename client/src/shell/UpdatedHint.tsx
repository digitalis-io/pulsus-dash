/**
 * The line under the header of a page that is older than the server (#423, T11-016): it says so once and offers to
 * reload, and never reloads by itself. With unsaved changes the browser asks first, as at any reload. Its code and its
 * texts are in the first chunk: after an update the server may no longer have this page's others.
 */
import { useSyncExternalStore } from 'react';
import { server, type ServerVersion } from '../app/serverVersion';
import { t } from '../i18n/t';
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
  if (!useSyncExternalStore(of.subscribe, of.isOther)) return null;
  return (
    <p className={cx(styles['banner'])} role="status">
      {t('updated.text')}{' '}
      <button type="button" className={cx(styles['retry'])} onClick={onReload}>
        {t('updated.reload')}
      </button>
    </p>
  );
}
