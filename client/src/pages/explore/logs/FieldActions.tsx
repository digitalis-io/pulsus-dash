/** Only and Not beside a value of an opened log line: seen on hover and focus, and always where nothing can hover. */
import type { JSX } from 'react';
import { tl } from '../../../i18n/messages.logPage';
import { cx } from '../../../kit/cx';
import type { FieldActionsProps } from '../../../logs/lineActions';
import styles from './FieldActions.module.css';

export function FieldActions(p: FieldActionsProps): JSX.Element {
  const what = { field: p.field, value: p.value };
  const button = (not: boolean) => (
    <button
      type="button"
      className={cx(styles['button'])}
      aria-label={tl(not ? 'field.not.of' : 'field.only.of', what)}
      {...(p.keys === true ? { tabIndex: -1 } : {})}
      onClick={(e) => {
        e.stopPropagation();
        p.onPick(not);
      }}
    >
      {tl(not ? 'field.not' : 'field.only')}
    </button>
  );
  return (
    <span className={cx(styles['actions'])} data-field-actions="">
      {button(false)}
      {button(true)}
    </span>
  );
}
