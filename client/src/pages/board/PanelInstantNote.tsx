/**
 * The header note of a saved instant panel that runs over the range (#551 §4; T22-020): Instant is
 * PromQL's, so a LogQL panel with `queryType: 'instant'` runs its range (log) query and says so. It
 * has the header badge's look. Nothing when `shown` is false.
 */
import type { JSX } from 'react';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

export function PanelInstantNote({ shown }: { readonly shown: boolean }): JSX.Element | null {
  if (!shown) return null;
  return (
    <span role="note" className={cx(styles['panelBadge'])} data-instant-note="">
      {t('panel.instant.logql')}
    </span>
  );
}
