/**
 * The board list dialogs (plan #61 Part B §4.5): New board, Rename and Delete. Each keeps its input
 * and stays open on a failure, and disables its primary button while its request runs. Rename and
 * Delete read the board first, so they always send the current etag. Loaded on demand, by the Boards
 * page and by the menu's tree (#877); New board asks for a folder once there is one.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useApi } from '../../app/providers';
import {
  BoardConflictError,
  PERSONAL_FOLDER,
  isApiError,
  type Board,
  type BoardSpec,
  type BoardRef,
  type FieldError,
} from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { checkBoardSpec } from '../../boards/spec';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { ModalDialog } from '../../kit/Dialog';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { useFileDrop } from '../../kit/useFileDrop';
import type { ImportDialogProps } from '../import/ImportDialog';
import type { BoardReportDialogProps } from '../import/BoardReportDialog';
import { LazyDialog, dialogLoader } from '../board/lazyDialog';
import { cx } from '../../kit/cx';
import styles from './BoardDialogs.module.css';
import { invalidateBoardFolders, invalidateBoardLists } from '../../boards/queries';
import { useBoardTree } from '../../shell/SidebarBoards';
import { NotPrivate } from '../../shell/NotPrivate';
import {
  buildModel,
  chosen,
  folderOptions,
  parentAt,
  stands,
  type Chosen,
} from '../../shell/tree/model';
import { tt } from '../../shell/tree/text';

/** Importing (#888) is a chunk of its own, with its worker and its texts. */
const importLoader = dialogLoader<ImportDialogProps>(async () => {
  const m = await import('../import/ImportDialog');
  return m.ImportDialog;
});
const reportLoader = dialogLoader<BoardReportDialogProps>(async () => {
  const m = await import('../import/BoardReportDialog');
  return m.BoardReportDialog;
});

/** False once the dialog is gone: an answer that comes later must not close the next one. */
function useLive(): RefObject<boolean> {
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}

/** The message of the field error at `pointer`, if any. */
function errorAt(fields: readonly FieldError[], pointer: string): string | null {
  const f = fields.find((x) => x.pointer === pointer);
  return f === undefined ? null : fieldMessage(f.messageKey);
}

function Actions({
  onCancel,
  primary,
  onPrimary,
  busy,
}: {
  onCancel: () => void;
  primary: string;
  onPrimary: () => void;
  busy: boolean;
}) {
  return (
    <div className={cx(styles['dialogActions'])}>
      <Button onPress={onCancel}>{t('boards.cancel')}</Button>
      <Button variant="primary" onPress={onPrimary} isDisabled={busy}>
        {primary}
      </Button>
    </div>
  );
}

function Failure({ text }: { text: string | null }) {
  return (
    <p role="alert" className={cx(styles['failure'])}>
      {text ?? ''}
    </p>
  );
}

/** The areas and folders to choose from; until the tree is in there is no choice. */
function useFolders(tenant: string) {
  const tree = useBoardTree(tenant).data;
  return useMemo(() => {
    const model = buildModel(tree ?? { folders: [], boards: [], truncated: false });
    return {
      model,
      loaded: tree !== undefined,
      options: tree === undefined ? [] : folderOptions(model.areas),
    };
  }, [tree]);
}

function NewBoardDialog({
  tenant,
  from,
  onClose,
  onCreated,
  onImport,
}: {
  tenant: string;
  /** The folder it was opened from. */
  from: Chosen;
  onClose: () => void;
  onCreated: (board: Board) => void;
  /** A dashboard file instead, into the folder chosen here. */
  onImport: (folder: Chosen, files?: readonly File[]) => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const live = useLive();
  const folders = useFolders(tenant);
  const [folder, setFolder] = useState(from);
  const [folderError, setFolderError] = useState<string | null>(null);
  /** The folder is gone: the board goes to the top level of the area it was meant for. */
  const toArea = (why: string): void => {
    const area = parentAt(folders.model, folder.area);
    if (area !== undefined) setFolder(chosen(area));
    setFolderError(why);
  };
  if (folders.loaded && !stands(folders.model, folder)) {
    const area = parentAt(folders.model, folder.area)?.title ?? '';
    toArea(tt('folder.left', { title: folder.title, area }));
  }
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useFileDrop((files) => {
    onImport(folder, files);
  }, true);

  const create = (): void => {
    if (busy) return;
    const spec: BoardSpec = { title: name, panels: [], sections: [] };
    const fields = checkBoardSpec(spec);
    setError(errorAt(fields, '/title'));
    setFolderError(null);
    setFailure(null);
    if (fields.length > 0) return;
    setBusy(true);
    api.createBoard(tenant, spec, folder.uid).then(
      (board) => {
        setBusy(false);
        if (live.current) onCreated(board);
        else void invalidateBoardLists(queryClient);
      },
      (e: unknown) => {
        setBusy(false);
        const at = (pointer: string) =>
          isApiError(e, 'invalid') ? errorAt(e.fields, pointer) : null;
        setError(at('/title'));
        const gone = at('/folder');
        if (gone !== null) {
          toArea(gone);
          void invalidateBoardFolders(queryClient);
        }
        if (at('/title') === null && at('/folder') === null) setFailure(t('boards.failed'));
      },
    );
  };

  return (
    <ModalDialog
      title={t('boards.newTitle')}
      icon="layout-dashboard"
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <TextField
          label={t('boards.name')}
          value={name}
          onChange={setName}
          error={error}
          autoFocus
          autoComplete="off"
        />
        {folders.options.length > 0 && (
          <Select
            label={t('boards.folder')}
            value={folder.uid}
            options={folders.options}
            onChange={(uid) => {
              const to = parentAt(folders.model, uid);
              if (to !== undefined) setFolder(chosen(to));
              setFolderError(null);
            }}
            error={folderError}
          />
        )}
        {folder.area === PERSONAL_FOLDER && !folders.model.private && <NotPrivate />}
        {/* Without a field for the folder, its error is here. */}
        <Failure text={failure ?? (folders.options.length === 0 ? folderError : null)} />
        <Actions onCancel={onClose} primary={t('boards.create')} onPrimary={create} busy={busy} />
      </form>
      <p className={cx(styles['instead'])}>
        {tt('import.have')}{' '}
        <Button
          variant="ghost"
          onHoverStart={() => {
            importLoader.load().catch(() => undefined);
          }}
          onPress={() => {
            onImport(folder);
          }}
        >
          {tt('import.it')}
        </Button>
      </p>
    </ModalDialog>
  );
}

function RenameBoardDialog({
  tenant,
  board,
  onClose,
  onGone,
}: {
  tenant: string;
  board: BoardRef;
  onClose: () => void;
  onGone: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const live = useLive();
  const [name, setName] = useState(board.title);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = (): void => {
    if (busy) return;
    setError(null);
    setFailure(null);
    setBusy(true);
    api
      .getBoard(tenant, board.uid)
      .then((head) => {
        const spec: BoardSpec = { ...head.spec, title: name };
        const fields = checkBoardSpec(spec);
        if (fields.length > 0) {
          setBusy(false);
          setError(errorAt(fields, '/title') ?? fieldMessage(fields[0]?.messageKey ?? ''));
          return;
        }
        return api.saveBoard(tenant, board.uid, head.etag, spec).then((r) => {
          queryClient.setQueryData(['board', tenant, board.uid], r.board);
          void invalidateBoardLists(queryClient);
          setBusy(false);
          if (live.current) onClose();
        });
      })
      .catch((e: unknown) => {
        setBusy(false);
        if (e instanceof BoardConflictError) setFailure(t('boards.renameConflict'));
        else if (isApiError(e, 'notFound')) {
          if (live.current) onGone();
          else void invalidateBoardLists(queryClient);
        } else if (isApiError(e, 'invalid') && errorAt(e.fields, '/title') !== null) {
          setError(errorAt(e.fields, '/title'));
        } else setFailure(t('boards.failed'));
      });
  };

  return (
    <ModalDialog
      title={t('boards.renameTitle')}
      icon="pencil"
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <TextField
          label={t('boards.name')}
          value={name}
          onChange={setName}
          error={error}
          autoFocus
          autoComplete="off"
        />
        <Failure text={failure} />
        <Actions onCancel={onClose} primary={t('boards.save')} onPrimary={save} busy={busy} />
      </form>
    </ModalDialog>
  );
}

function DeleteBoardDialog({
  tenant,
  board,
  onClose,
  onDeleted,
}: {
  tenant: string;
  board: BoardRef;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const live = useLive();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const done = (): void => {
    onDeleted();
    queryClient.removeQueries({ queryKey: ['board', tenant, board.uid] });
    void invalidateBoardLists(queryClient);
    if (live.current) onClose();
  };

  const remove = (): void => {
    if (busy) return;
    setFailure(null);
    setBusy(true);
    api
      .getBoard(tenant, board.uid)
      .then((head) => api.deleteBoard(tenant, board.uid, head.etag))
      .then(
        () => {
          setBusy(false);
          done();
        },
        (e: unknown) => {
          setBusy(false);
          if (e instanceof BoardConflictError) setFailure(t('boards.deleteConflict'));
          else if (isApiError(e, 'notFound')) done();
          else setFailure(t('boards.failed'));
        },
      );
  };

  return (
    <ModalDialog
      title={t('boards.deleteTitle')}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <p className={cx(styles['body'])}>{t('boards.deleteBody', { title: board.title })}</p>
      <Failure text={failure} />
      <Actions
        onCancel={onClose}
        primary={t('boards.deleteConfirm')}
        onPrimary={remove}
        busy={busy}
      />
    </ModalDialog>
  );
}

export type BoardDialog =
  | { readonly kind: 'new'; readonly folder: Chosen }
  /** Import dashboards (#888), with the files that were dropped. */
  | { readonly kind: 'import'; readonly folder: Chosen; readonly files?: readonly File[] }
  | { readonly kind: 'rename' | 'delete' | 'report'; readonly board: BoardRef };

export interface BoardDialogsProps {
  readonly open: BoardDialog;
  readonly tenant: string;
  readonly onClose: () => void;
  readonly onCreated?: (board: Board) => void;
  /** Rename found the board deleted. */
  readonly onGone?: () => void;
  readonly onDeleted?: () => void;
}

const nothing = (): void => undefined;

export function BoardDialogs(p: BoardDialogsProps) {
  const { tenant, onClose } = p;
  const [instead, setInstead] = useState<BoardDialog | null>(null);
  const open = instead ?? p.open;
  if (open.kind === 'import')
    return (
      <LazyDialog
        loader={importLoader}
        title={tt('import.title')}
        size="sheet"
        failed={t('lazy.failed')}
        onClose={onClose}
        props={{
          tenant,
          from: open.folder,
          onClose,
          ...(open.files === undefined ? {} : { files: open.files }),
        }}
      />
    );
  if (open.kind === 'report')
    return (
      <LazyDialog
        loader={reportLoader}
        title={tt('import.report')}
        size="editor"
        failed={t('lazy.failed')}
        onClose={onClose}
        props={{ tenant, board: open.board, onClose }}
      />
    );
  if (open.kind === 'new')
    return (
      <NewBoardDialog
        tenant={tenant}
        from={open.folder}
        onClose={onClose}
        onCreated={p.onCreated ?? nothing}
        onImport={(folder, files) => {
          setInstead({ kind: 'import', folder, ...(files && { files }) });
        }}
      />
    );
  const { board } = open;
  return open.kind === 'rename' ? (
    <RenameBoardDialog
      tenant={tenant}
      board={board}
      onClose={onClose}
      onGone={p.onGone ?? nothing}
    />
  ) : (
    <DeleteBoardDialog
      tenant={tenant}
      board={board}
      onClose={onClose}
      onDeleted={p.onDeleted ?? nothing}
    />
  );
}
