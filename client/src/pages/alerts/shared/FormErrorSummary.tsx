/**
 * What must be corrected before a save (#763 §4.5): focused when it appears; an entry with a field
 * goes to it. The fields show the same texts beside them.
 */
import { useId, type JSX, type Ref } from 'react';
import type { ContactError } from '../../../alerts/contacts/errors';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import styles from './Shared.module.css';

export function FormErrorSummary({
  ref,
  errors,
  onGo,
}: {
  readonly ref?: Ref<HTMLDivElement>;
  readonly errors: readonly ContactError[];
  readonly onGo: (e: ContactError) => void;
}): JSX.Element {
  const id = useId();
  const n = errors.length;
  return (
    <div
      ref={ref}
      role="alert"
      aria-labelledby={id}
      tabIndex={-1}
      className={cx(styles['summary'])}
      data-error-summary=""
    >
      <h2 id={id} className={cx(styles['summaryTitle'])}>
        {n === 1 ? tc('contacts.errors.one') : tc('contacts.errors.many', { n })}
      </h2>
      <ul className={cx(styles['summaryList'])}>
        {errors.map((e, i) => {
          const text =
            e.where === '' ? e.text : tc('contacts.errors.at', { where: e.where, text: e.text });
          return (
            <li key={`${String(i)}|${e.key}`}>
              {e.uid === null && e.field === null ? (
                <span className={cx(styles['summaryText'])}>{text}</span>
              ) : (
                <Button
                  variant="ghost"
                  className={cx(styles['summaryLink'])}
                  onPress={() => {
                    onGo(e);
                  }}
                >
                  {text}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
