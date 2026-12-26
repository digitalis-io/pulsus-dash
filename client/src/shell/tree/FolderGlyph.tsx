/** The folder of the board tree (#877): a back, and a front flap that tilts down when open. */
import { cx } from '../../kit/cx';
import styles from './FolderGlyph.module.css';

export function FolderGlyph({ open = false, empty = false }: { open?: boolean; empty?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(styles['folder'])}
      data-open={open ? '' : undefined}
      data-empty={empty ? '' : undefined}
    >
      <span className={cx(styles['flap'])} />
    </span>
  );
}
