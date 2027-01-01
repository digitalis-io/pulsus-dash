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
import { buildModel, parentAt, type ParentNode } from '../../shell/tree/model';
import { refusal } from '../../shell/tree/text';
import dialog from '../../shell/tree/TreeDialogs.module.css';
import { isOver, isPrivateAsked, placeOf, td, whyNot } from './deletedText';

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
  /** A folder was made, and nothing came into it: what to say of it. */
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
  const [folder, setFolder] = useState<string | null>(row.folder);
  const [makes, setMakes] = useState(false);
  const [isPrivate, setPrivate] = useState(row.private);
  const [error, setError] = useState('');
  /** The folder that was made here: a second try takes it, and makes no other. `parent`: where it is, with its title. */
  const made = useRef<{ readonly uid: string; readonly parent: ParentNode } | null>(null);
  /** No answer came when it was to be made. */
  const maybeMade = useRef(false);

  const gone = row.folderGone?.at(-1);
  const at = folder === null || model === null ? undefined : parentAt(model, folder);
  const chooses = gone !== undefined && areas !== null;
  const isWaiting = gone !== undefined && areas === null && !tree.isError;

  /** The folder that is made again, in `to`. */
  const makeIn = async (title: string, to: ParentNode): Promise<string> => {
    if (made.current === null && maybeMade.current) {
      const { folders } = await api.getBoardTree(tenant);
      const there = folders.find((f) => f.parent === to.uid && f.title === title);
      if (there !== undefined) made.current = { uid: there.uid, parent: to };
    }
    if (made.current === null) {
      maybeMade.current = true;
      const { uid } = await api.createFolder(tenant, title, to.uid);
      made.current = { uid, parent: to };
    } else if (made.current.parent.uid !== to.uid) {
      await api.updateFolder(tenant, made.current.uid, { parent: to.uid });
      made.current = { uid: made.current.uid, parent: to };
    }
    maybeMade.current = false;
    return made.current.uid;
  };
  const folderFor = async (): Promise<string | undefined> => {
    if (!chooses || at === undefined) return undefined;
    if (!makes) return at.uid;
    try {
      return await makeIn(gone, at);
    } catch (e) {
      if (!isUnanswered(e)) maybeMade.current = false;
      setError(
        isApiError(e, 'invalid')
          ? refusal(e).text
          : td(isUnanswered(e) ? 'make.unsure' : 'make.failed', { folder: gone }),
      );
      throw e;
    } finally {
      void invalidateBoardFolders(queryClient);
    }
  };
  const send = async (): Promise<void> => {
    setError('');
    const to = await folderFor();
    try {
      const r = await (
        await api.boardHistory()
      ).bringBack(row.uid, {
        ...(to === undefined ? {} : { folder: to }),
        ...(isPrivate ? { showPrivate: true } : {}),
      });
      if (to === made.current?.uid) made.current = null;
      onDone(r);
    } catch (e) {
      if (isPrivateAsked(e)) setPrivate(true);
      else if (isApiError(e, 'invalid') && e.fields.length > 0) {
        setError(refusal(e).text);
        // A folder that isn't there any more.
        made.current = null;
        void invalidateBoardFolders(queryClient);
      } else setError(whyNot(e, row.title));
      if (isOver(e)) onOver();
      throw e;
    }
  };
  const close = (): void => {
    const left = made.current;
    onClose();
    if (left !== null && gone !== undefined)
      onLeft(td('made.empty', { folder: gone, to: left.parent.title }));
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
              setFolder(to?.uid ?? null);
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
