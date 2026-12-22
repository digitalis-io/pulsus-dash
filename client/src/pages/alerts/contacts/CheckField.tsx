/** A checkbox with its error, linked to it (T08-008); the kit's has no error of its own. */
import { useId, type JSX, type ReactNode } from 'react';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import styles from './Contacts.module.css';

export function CheckField(p: {
  readonly isSelected: boolean;
  readonly isDisabled: boolean;
  readonly onChange: (on: boolean) => void;
  readonly error: string | null;
  readonly children: string;
  /** A line under it that describes it, before the error. */
  readonly hint?: ReactNode;
}): JSX.Element {
  const id = useId();
  const described = [
    ...(p.hint === undefined ? [] : [`${id}h`]),
    ...(p.error === null ? [] : [`${id}e`]),
  ].join(' ');
  return (
    <div className={cx(styles['check'])}>
      <Checkbox
        isSelected={p.isSelected}
        isDisabled={p.isDisabled}
        isInvalid={p.error !== null}
        validationBehavior="aria"
        onChange={p.onChange}
        {...(described === '' ? {} : { 'aria-describedby': described })}
      >
        {p.children}
      </Checkbox>
      {p.hint !== undefined && (
        <p id={`${id}h`} className={cx(styles['hint'], styles['indent'])}>
          {p.hint}
        </p>
      )}
      {p.error !== null && (
        <p id={`${id}e`} className={cx(styles['fieldError'], styles['indent'])}>
          {p.error}
        </p>
      )}
    </div>
  );
}
