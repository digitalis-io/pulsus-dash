/**
 * Where a deleted board goes whose folder is gone too, and the word of who brings back what nobody else saw (SRF-092): one of
 * the dialogs of boards and folders. The folder can be made again, in the one chosen.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { isUnanswered, type BoardReturned, type DeletedBoard } from '../../api/boardHistory';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { invalidateBoardFolders } from '../../boards/queries';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { useBoardTree } from '../../shell/SidebarBoards';
import { ChangeDialog, Failure } from '../../shell/tree/ChangeDialog';
import { FolderPicker } from '../../shell/tree/FolderPicker';
import { buildModel, parentAt } from '../../shell/tree/model';
import { isGone, refusal } from '../../shell/tree/text';
import dialog from '../../shell/tree/TreeDialogs.module.css';
import { isFolderRefused, isOver, isPrivateAsked, placeOf, td, whyNot } from './deletedText';
import { MadeFolders, MovedAway } from './madeFolders';

export function BringBackDialog({
  tenant,
  row,
  onClose,
  onDone,
  onOver,
  onLeft,
}: {
  readonly tenant: string;
  readonly row: DeletedBoard;
  readonly onClose: () => void;
  readonly onDone: (r: BoardReturned) => void;
  /** It isn't deleted any more. */
  readonly onOver: () => void;
  /** The same, when the board didn't come back. */
  readonly onLeft: (text: string) => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const tree = useBoardTree(tenant);
  const model = useMemo(
    () => (tree.data === undefined ? null : buildModel(tree.data)),
    [tree.data],
  );
  // A return doesn't change the area.
  const areas = model === null ? null : [model.areas[row.area === 'personal' ? 1 : 0]];
  /** Undefined: nothing was chosen here, so it is the row's, which may change while the dialog is open. */
  const [chosen, setChosen] = useState<string | null>();
  const folder = chosen === undefined ? row.folder : chosen;
  const [makes, setMakes] = useState(false);
  const [isAsked, setAsked] = useState(false);
  const isPrivate = isAsked || row.private;
  const [error, setError] = useState('');
  const gone = row.folderGone?.at(-1);
  const [made] = useState(() => new MadeFolders(api, tenant));
  /** Cancel ends nothing that was sent, but nothing more is sent after it. */
  const isSending = useRef(false);
  const isClosed = useRef(false);

  const at = folder === null || model === null ? undefined : parentAt(model, folder);
  const chooses = gone !== undefined && areas !== null;
  const isWaiting = gone !== undefined && areas === null && !tree.isError;

  /** Where it goes: always said, so that it never comes back into another folder than the one that is read here. */
  const folderFor = async (): Promise<string> => {
    if (!chooses || at === undefined) return row.folder;
    if (!makes) return at.uid;
    try {
      return await made.make(gone, at);
    } catch (e) {
      setError(
        e instanceof MovedAway
          ? e.message
          : isApiError(e, 'invalid')
            ? refusal(e).text
            : td(isUnanswered(e) ? 'make.unsure' : 'make.failed', { folder: gone }),
      );
      throw e;
    } finally {
      void invalidateBoardFolders(queryClient);
    }
  };
  const tell = async (): Promise<void> => {
    const text = await made.left(row.title);
    if (text !== '') onLeft(text);
  };
  const bring = async (): Promise<void> => {
    const to = await folderFor();
    if (isClosed.current) return;
    try {
      const r = await (
        await api.boardHistory()
      ).bringBack(row.uid, { folder: to, ...(isPrivate ? { showPrivate: true } : {}) });
      made.isIn(r.folder);
      onDone(r);
      // It is back: what is said of the others comes when it is known.
      void tell();
    } catch (e) {
      if (isUnanswered(e)) made.mayHold(to);
      if (isPrivateAsked(e)) setAsked(true);
      else if (isFolderRefused(e)) {
        setError(refusal(e).text);
        // It isn't there any more, or is in the other area. The row is read again with the folders.
        if (isGone(e)) made.forget(to);
        else made.setAside(to);
        void invalidateBoardFolders(queryClient);
      } else setError(whyNot(e, row.title));
      if (isOver(e)) onOver();
      throw e;
    }
  };
  const send = async (): Promise<void> => {
    setError('');
    isSending.current = true;
    try {
      await bring();
    } finally {
      isSending.current = false;
      if (isClosed.current) void tell();
    }
  };
  const close = (): void => {
    isClosed.current = true;
    onClose();
    if (!isSending.current) void tell();
  };
  return (
    <ChangeDialog
      title={td('title', { title: row.title })}
      icon="layout-dashboard"
      primary={td(isPrivate ? 'show' : 'back')}
      question={isPrivate ? td('private.ask') : null}
      disabled={isWaiting || (chooses && at === undefined)}
      send={send}
      onSent={close}
      onClose={close}
    >
      {gone !== undefined && (
        <p className={cx(dialog['body'])}>
          {tree.isError && areas === null
            ? td('folder.around', { folder: gone, to: placeOf(row) })
            : td('folder.gone', { folder: gone })}
        </p>
      )}
      {chooses && (
        <>
          <FolderPicker
            label={td('to')}
            areas={areas}
            value={at?.uid ?? null}
            start={row.folder}
            blocked={() => null}
            onChange={(to) => {
              setChosen(to?.uid ?? null);
              setError('');
            }}
          />
          <Checkbox isSelected={makes} onChange={setMakes} isDisabled={at === undefined}>
            {td('make', { folder: gone, to: at?.title ?? '' })}
          </Checkbox>
        </>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}
