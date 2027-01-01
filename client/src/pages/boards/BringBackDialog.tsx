/**
 * Where a deleted board goes whose folder is gone too, and the word of who brings back what nobody else saw (SRF-092): one of
 * the dialogs of boards and folders. The folder can be made again, in the one chosen.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import type { BoardReturned, DeletedBoard } from '../../api/boardHistory';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { invalidateBoardFolders } from '../../boards/queries';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { useBoardTree } from '../../shell/SidebarBoards';
import { ChangeDialog, Failure } from '../../shell/tree/ChangeDialog';
import { FolderPicker } from '../../shell/tree/FolderPicker';
import { buildModel, parentAt } from '../../shell/tree/model';
import { refusal } from '../../shell/tree/text';
import dialog from '../../shell/tree/TreeDialogs.module.css';
import { isPrivateAsked, placeOf, td, whyNot } from './deletedText';

export function BringBackDialog({
  tenant,
  row,
  onClose,
  onDone,
}: {
  readonly tenant: string;
  readonly row: DeletedBoard;
  readonly onClose: () => void;
  readonly onDone: (r: BoardReturned) => void;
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
  /** The folder that was made here: a second try takes it, and makes no other. */
  const made = useRef<{ readonly uid: string; readonly parent: string } | null>(null);

  const gone = row.folderGone?.at(-1);
  const at = folder === null || model === null ? undefined : parentAt(model, folder);
  const chooses = gone !== undefined && areas !== null;
  const isWaiting = gone !== undefined && areas === null && !tree.isError;

  const folderFor = async (): Promise<string | undefined> => {
    if (!chooses || at === undefined) return undefined;
    if (!makes) return at.uid;
    if (made.current?.parent !== at.uid) {
      const { uid } = await api.createFolder(tenant, gone, at.uid);
      made.current = { uid, parent: at.uid };
      void invalidateBoardFolders(queryClient);
    }
    return made.current.uid;
  };
  const send = async (): Promise<void> => {
    setError('');
    try {
      const to = await folderFor();
      const r = await (
        await api.boardHistory()
      ).bringBack(row.uid, {
        ...(to === undefined ? {} : { folder: to }),
        ...(isPrivate ? { showPrivate: true } : {}),
      });
      onDone(r);
    } catch (e) {
      if (isPrivateAsked(e)) setPrivate(true);
      else if (isApiError(e, 'invalid') && e.fields.length > 0) {
        setError(refusal(e).text);
        // A folder that isn't there any more.
        made.current = null;
        void invalidateBoardFolders(queryClient);
      } else setError(whyNot(e, row.title));
      throw e;
    }
  };
  return (
    <ChangeDialog
      title={td('title', { title: row.title })}
      icon="layout-dashboard"
      primary={td(isPrivate ? 'show' : 'back')}
      question={isPrivate ? td('private.ask') : null}
      disabled={isWaiting || (chooses && at === undefined)}
      send={send}
      onSent={onClose}
      onClose={onClose}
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
