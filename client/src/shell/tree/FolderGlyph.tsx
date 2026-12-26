/** The folder of the board tree (#877): a back, and a front flap that tilts down when open. */
import { cx } from '../../kit/cx';
import styles from './FolderGlyph.module.css';

/** An area of the tree (#879): two people for Shared, one for Personal. */
export function AreaGlyph({ personal }: { personal: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(styles['area'])}
      data-personal={personal ? '' : undefined}
    />
  );
}

export function FolderGlyph({
  open = false,
  empty = false,
  personal = false,
}: {
  open?: boolean;
  empty?: boolean;
  personal?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(styles['folder'])}
      data-open={open ? '' : undefined}
      data-empty={empty ? '' : undefined}
      data-personal={personal ? '' : undefined}
    >
      <span className={cx(styles['flap'])} />
    </span>
  );
}
