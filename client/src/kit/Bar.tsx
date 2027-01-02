/** The row over a page, as a board's: what is chosen at the left, what can be done at the right. */
import type { JSX, ReactNode, Ref } from 'react';
import styles from './Bar.module.css';
import { cx } from './cx';

export function Bar({
  ref,
  chosen,
  label,
  actions,
  isWide = false,
}: {
  readonly chosen: ReactNode;
  readonly label: string;
  readonly actions: ReactNode;
  /** Only the first of what is chosen stands beside the actions, if it fits there in one line; the rest has the whole width below. */
  readonly isWide?: boolean;
  /** Of the actions. */
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div className={cx(styles['bar'], styles['still'], isWide && styles['wide'])}>
      <div className={cx(styles['chosen'])}>{chosen}</div>
      <div
        ref={ref}
        className={cx(styles['toolbar'])}
        role="group"
        aria-label={label}
        data-bar-actions=""
      >
        {actions}
      </div>
    </div>
  );
}

/** One line of chips and fields in it; they go on below where there is no room. */
export function ChipRow({
  ref,
  children,
}: {
  readonly ref?: Ref<HTMLDivElement>;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div ref={ref} className={cx(styles['filterBar'], styles['chips'])}>
      {children}
    </div>
  );
}
