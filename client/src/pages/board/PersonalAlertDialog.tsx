/**
 * An alert on a panel of a board in Personal (#879, IA-029): alert rules reach other people, so they link
 * to shared boards only. The rule is made without a link, with the panel's queries, or the board moves to
 * Shared first and the rule is made as on any other board.
 */
import { useState, type JSX } from 'react';
import { ta } from '../../alerts/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { useBoardTree } from '../../shell/SidebarBoards';
import { treeDialogsLoader } from '../../shell/tree/dialogs';
import { areaOf, buildModel } from '../../shell/tree/model';
import styles from './AlertAuthoring.module.css';
import { LazyDialog } from './lazyDialog';

export interface PersonalAlertDialogProps {
  readonly tenant: string;
  readonly board: string;
  readonly onUnlinked: () => void;
  /** The board is in Shared now; what was done, for the board's live region. */
  readonly onShared: (text: string) => void;
  readonly onClose: () => void;
}

export function PersonalAlertDialog(p: PersonalAlertDialogProps): JSX.Element {
  const tree = useBoardTree(p.tenant).data;
  const [moving, setMoving] = useState(false);
  const model = tree === undefined ? null : buildModel(tree);
  const node = model?.boards.get(p.board);
  if (moving && model !== null && node !== undefined)
    return (
      <LazyDialog
        loader={treeDialogsLoader}
        props={{
          ask: { kind: 'move', node, to: model.areas[0] },
          tenant: p.tenant,
          model,
          whole: tree?.truncated === false,
          // The move closes its dialog after `onDone`: then this one is gone already.
          onClose: () => {
            setMoving(false);
          },
          onDone: (text, _made, moved) => {
            if (moved !== undefined && !areaOf(moved.to).personal) p.onShared(text);
          },
        }}
        title={ta('alerts.personal.share')}
        failed={t('boards.failed')}
        onClose={() => {
          setMoving(false);
        }}
      />
    );
  return (
    <ModalDialog
      title={ta('alerts.personal.title')}
      icon="bell"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <p className={cx(styles['say'])}>{ta('alerts.personal.body')}</p>
      <div className={cx(styles['footer'])}>
        <Button onPress={p.onClose}>{ta('alerts.personal.cancel')}</Button>
        <Button
          isDisabled={node === undefined}
          onPress={() => {
            setMoving(true);
          }}
        >
          {ta('alerts.personal.share')}
        </Button>
        <Button variant="primary" onPress={p.onUnlinked}>
          {ta('alerts.personal.unlinked')}
        </Button>
      </div>
    </ModalDialog>
  );
}
