/** The text of a query on a page of its own: the field of the panel editor, as high as its text, with what is said of it below. */
import type { JSX, ReactNode } from 'react';
import { cx } from './cx';
import styles from './QueryField.module.css';

/** For an editor of any language. */
export const queryEditor = cx(styles['queryEditor'], styles['low']);

export function QueryField(p: {
  /** Of what is said, which Run is described by. */
  readonly id?: string;
  /** With the class `queryEditor`; null: not there yet. */
  readonly editor: ReactNode;
  /** In place of the editor until it is there, so that nothing jumps. */
  readonly text: string;
  readonly hint: string;
  /** Before the field: which of several it is. */
  readonly before?: ReactNode;
  /** Behind it. */
  readonly tools?: ReactNode;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div className={cx(styles['line'])}>
      <div className={cx(styles['row'])}>
        {p.before}
        {p.editor ?? (
          <div className={cx(styles['queryEditor'], styles['low'], styles['waits'])}>
            {p.text === '' ? <span>{p.hint}</span> : p.text}
          </div>
        )}
        {p.tools}
      </div>
      <div id={p.id} className={cx(styles['said'])}>
        {p.children}
      </div>
    </div>
  );
}
