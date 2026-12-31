/**
 * The last line of a chart's tooltip: the key that opens its values as text (`ValueGrabDialog`). While the cursor is in
 * a text field, where C is a letter, it is Ctrl+C.
 */
import { useSyncExternalStore, type JSX } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { focused } from './valueGrab';
import styles from './ChartFrame.module.css';

const COPY_KEYS = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘C' : 'Ctrl+C';

const watch = (onChange: () => void): (() => void) => {
  document.addEventListener('focusin', onChange);
  document.addEventListener('focusout', onChange);
  return () => {
    document.removeEventListener('focusin', onChange);
    document.removeEventListener('focusout', onChange);
  };
};
const isTyping = (): boolean => inTextField(focused());

export function CopyHint(): JSX.Element {
  const typing = useSyncExternalStore(watch, isTyping);
  return (
    <div className={cx(styles['copyHint'])} data-copy-hint="">
      <kbd>{typing ? COPY_KEYS : 'C'}</kbd> {t('chart.grab.hint')}
    </div>
  );
}
