/** The line that says what was done (`TreeNote`), on a page: at the foot of the window, clear of the menu. */
import { cx } from '../../kit/cx';
import styles from './TreeActions.module.css';
import { TreeNote, type Note } from './TreeNote';

export function PageNote<U>(p: {
  readonly note: Note<U>;
  readonly onUndo: (undo: U) => void;
  readonly onEnd: () => void;
}) {
  return <TreeNote {...p} shown over={cx(styles['over'])} />;
}
