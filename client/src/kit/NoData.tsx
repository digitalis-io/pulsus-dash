/**
 * "No data" in the middle of its box (#888, VIZ-151): the one look of a panel, a chart of Explore, a
 * log list and a map whose complete answer has nothing to draw. Muted, with no icon, frame, axes or
 * legend. In a low box the detail goes from sight and stays for a screen reader. It is no live region: a
 * refresh would read it out again and again.
 */
import type { CSSProperties, JSX } from 'react';
import { tp } from '../boards/t';
import { cx } from './cx';
import styles from './NoData.module.css';

export interface NoDataProps {
  /** Default: "No data". */
  readonly text?: string;
  /** Default: "Nothing in this time range"; null: none. */
  readonly detail?: string | null;
  /** The text as large as a stat's value (a stat's own text for no value). */
  readonly large?: boolean;
}

export function NoData({
  text = tp('panel.noData'),
  detail = tp('panel.noData.range'),
  large = false,
}: NoDataProps): JSX.Element {
  // The canvas fits a value to its tile by its length; so does the size here.
  const chars = { '--chars': Math.max(1, Array.from(text).length) } as CSSProperties;
  return (
    <div className={cx(styles['root'])} data-no-data="">
      <p
        className={cx(styles['text'], large && styles['large'])}
        {...(large ? { style: chars } : {})}
      >
        {text}
      </p>
      {detail !== null && <p className={cx(styles['detail'])}>{detail}</p>}
    </div>
  );
}
