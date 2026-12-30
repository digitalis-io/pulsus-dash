/** The last line of a tooltip that the keyboard opened: the key that opens its values as text (`ValueGrabDialog`). */
import type { JSX } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './ChartFrame.module.css';

export function CopyHint(): JSX.Element {
  return (
    <div className={cx(styles['copyHint'])} data-copy-hint="">
      <kbd>C</kbd> {t('chart.grab.hint')}
    </div>
  );
}
