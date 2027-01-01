/** A field to search in, as that of a board's variable: in the head of a section, or as wide as the room. */
import type { InputHTMLAttributes, JSX, Ref } from 'react';
import { cx } from './cx';
import styles from './SearchField.module.css';

/** For a field with more in it, such as suggestions. */
export const searchBox = cx(styles['search'], styles['wide']);
export const searchInput = cx(styles['input']);

export function SearchField({
  value,
  onChange,
  isWide = false,
  after,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'className' | 'value'> & {
  readonly ref?: Ref<HTMLInputElement>;
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly isWide?: boolean;
  /** At its end. */
  readonly after?: JSX.Element | false;
}): JSX.Element {
  return (
    <span className={cx(styles['search'], styles[isWide ? 'wide' : 'narrow'])}>
      <input
        type="text"
        autoComplete="off"
        spellCheck={false}
        {...rest}
        className={cx(styles['input'])}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      {after}
    </span>
  );
}
