/** The row over a page, as a board's: what is chosen at the left, what can be done at the right. */
import type { JSX, ReactNode, Ref } from 'react';
import styles from './Bar.module.css';
import { cx } from './cx';

export function Bar({
  ref,
  chosen,
  label,
  actions,
}: {
  readonly chosen: ReactNode;
  readonly label: string;
  readonly actions: ReactNode;
  /** Of the actions. */
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div className={cx(styles['bar'], styles['still'])}>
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
