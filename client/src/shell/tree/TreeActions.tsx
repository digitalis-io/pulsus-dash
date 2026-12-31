/**
 * What a page does with boards and folders by the tree's own menus (#877): the menu of a row, the dialog it
 * asks for, and a line that says what was done, with Undo after a move. The menu's tree has its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCan } from '../../app/can';
import type { Folder } from '../../api/types';
import { cx } from '../../kit/cx';
import { AskDialog } from './AskDialog';
import type { TreeAsk } from './asks';
import { focusLost, useAfterDialog } from './focusLost';
import { EMPTY_MODEL, isPlaced, type TreeModel } from './model';
import type { Moved } from './moves';
import { TreeMenu, type MenuFor } from './TreeMenu';
import { NO_NOTE, TreeNote, unfinished, type Note } from './TreeNote';
import { useUndo } from './useUndo';
import styles from './TreeActions.module.css';

export interface TreeActionsProps {
  readonly tenant: string;
  readonly model: TreeModel;
  /** False: the tree was cut, or could not be read. */
  readonly whole: boolean;
  readonly ask: TreeAsk | null;
  readonly onAsk: (ask: TreeAsk | null) => void;
  /** The row whose menu is open, and a board's address for it. */
  readonly menu?: {
    readonly of: MenuFor | null;
    readonly close: () => void;
    readonly href: (board: string) => string;
  };
  /** A change was made, and with it perhaps a folder. */
  readonly onDone?: (ask: TreeAsk, made?: Folder) => void;
  /** A dialog has closed, and has given the focus back. */
  readonly onRest?: () => void;
  /** A dialog has closed and nothing has the focus. */
  readonly onLost?: () => void;
}

export function TreeActions(p: TreeActionsProps) {
  const { tenant, model, ask, onAsk, menu, onDone, onRest, onLost } = p;
  const mayWrite = useCan('board.write');
  const [note, setNote] = useState<Note>(NO_NOTE);
  const say = useCallback((text: string): void => {
    setNote({ text });
  }, []);
  const endNote = useCallback((): void => {
    setNote(NO_NOTE);
  }, []);
  const asked = useRef(ask);
  useEffect(() => {
    asked.current = ask;
  }, [ask]);
  const undo = useUndo(tenant, say, (a: TreeAsk, moved: Moved): void => {
    // The server's question may come late: a dialog opened meanwhile stays.
    if (asked.current === null) onAsk(a);
    else setNote(unfinished(moved));
  });
  const afterDialog = useAfterDialog();
  const close = (): void => {
    onAsk(null);
    afterDialog(() => {
      if (focusLost()) onLost?.();
      onRest?.();
    });
  };
  return (
    <>
      <TreeNote
        note={note}
        shown
        over={cx(styles['over'])}
        onEnd={endNote}
        onUndo={(moved) => {
          endNote();
          onLost?.();
          void undo(moved);
        }}
      />
      {menu !== undefined && menu.of !== null && (
        <TreeMenu
          menu={menu.of}
          tenant={tenant}
          href={menu.href}
          mayWrite={mayWrite}
          mayMove={model !== EMPTY_MODEL}
          onAsk={onAsk}
          onNote={say}
          onClose={menu.close}
        />
      )}
      {ask !== null && (
        <AskDialog
          ask={ask}
          tenant={tenant}
          model={model}
          whole={p.whole}
          onClose={close}
          onDone={(text, made, moved) => {
            // Where a board was that the tree doesn't list is not known: nothing can take it back there.
            setNote(moved !== undefined && isPlaced(moved.node) ? { text, undo: moved } : { text });
            onDone?.(ask, made);
          }}
        />
      )}
    </>
  );
}
