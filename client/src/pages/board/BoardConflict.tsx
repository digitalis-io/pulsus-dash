/**
 * "This board was changed" (plan #61 Part B §4.4): a save hit a newer version. The user keeps
 * their draft as a new version or loads the other one; the dialog closes only by one of the two. If the
 * other one has settings this version doesn't know (#888), a save of the draft would remove them: it isn't
 * offered, with the reason, and the draft can be kept open instead.
 */
import type { Board } from '../../api/types';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import styles from './Board.module.css';

export function BoardConflict({
  current,
  newer,
  onOverwrite,
  onKeep,
  onTakeTheirs,
}: {
  current: Board;
  /** `current` has settings this version doesn't know. */
  newer: boolean;
  onKeep: () => void;
  onOverwrite: () => void;
  onTakeTheirs: () => void;
}) {
  return (
    <ModalDialog
      title={t('board.conflictTitle')}
      icon="info"
      isOpen
      isDismissable={false}
      onOpenChange={() => undefined}
    >
      <p className={cx(styles['dialogBody'])}>
        {t('board.conflictBody', { version: current.version })}
      </p>
      {newer && <p className={cx(styles['dialogBody'])}>{tp('board.conflictNewer')}</p>}
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={onTakeTheirs}>{t('board.discardMine')}</Button>
        {newer ? (
          <Button variant="primary" onPress={onKeep}>
            {tp('board.keepEditing')}
          </Button>
        ) : (
          <Button variant="primary" onPress={onOverwrite}>
            {t('board.overwrite')}
          </Button>
        )}
      </div>
    </ModalDialog>
  );
}
