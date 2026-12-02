/**
 * Panel header notes with the header badge's look. A saved instant panel that runs over the range
 * (#551 §4; T22-020): Instant is PromQL's, so a LogQL panel with `queryType: 'instant'` runs its
 * range (log) query and says so. Nothing when `shown` is false.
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

/**
 * The header note of a line whose fields mix units on one axis (#421, T27-006): a third unit
 * dimension stays on the left axis, so its ticks read another unit than some series. Nothing when
 * `shown` is false.
 */
export function PanelUnitsNote({ shown }: { readonly shown: boolean }): JSX.Element | null {
  if (!shown) return null;
  return (
    <span role="note" className={cx(styles['panelBadge'])} data-units-note="">
      {t('panel.fields.mixedUnits')}
    </span>
  );
}
