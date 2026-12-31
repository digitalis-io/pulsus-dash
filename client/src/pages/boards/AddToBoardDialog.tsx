/**
 * "Add to a board" (SRF-082): a board found by its name, or a new one in a folder of one's choice, gets the panel that a query
 * page made of what it shows. Loaded on demand. It closes when the panel is there; until then it stays, with what is wrong.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useApi } from '../../app/providers';
import { PERSONAL_FOLDER, ROOT_FOLDER, type FieldError } from '../../api/types';
import {
  BoardAdder,
  sentMemory,
  type NewPanel,
  type NotAdded,
  type SentMemory,
} from '../../boards/addPanel';
import { fieldMessage } from '../../boards/fieldMessages';
import { invalidateBoardFolders, invalidateBoardLists } from '../../boards/queries';
import { tb } from '../../i18n/messages.addToBoard';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { NotPrivate } from '../../shell/NotPrivate';
import { useBoardTree } from '../../shell/SidebarBoards';
import { BoardPicker } from '../../shell/tree/BoardPicker';
import {
  areaOf,
  buildModel,
  EMPTY_MODEL,
  folderOptions,
  parentAt,
  pathText,
} from '../../shell/tree/model';
import styles from './BoardDialogs.module.css';

/** Where a panel went. */
export interface AddedTo {
  readonly uid: string;
  readonly title: string;
  /** With the folders around it. */
  readonly path: string;
}

export interface AddToBoardDialogProps {
  readonly tenant: string;
  readonly panel: NewPanel;
  readonly onClose: () => void;
  readonly onAdded: (to: AddedTo) => void;
}

/** What was sent and never answered, for as long as the app runs. */
const memories = new WeakMap<QueryClient, SentMemory>();
function memoryOf(client: QueryClient): SentMemory {
  let m = memories.get(client);
  if (m === undefined) memories.set(client, (m = sentMemory()));
  return m;
}

const NONE: readonly FieldError[] = [];
const at = (fields: readonly FieldError[], pointer: string): string | null => {
  const f = fields.find((x) => x.pointer === pointer);
  return f === undefined ? null : fieldMessage(f.messageKey);
};

/** What is wrong, but for what stands at its own field. */
function whatIsWrong(r: NotAdded): string {
  if (r.reason === 'full') return r.text ?? '';
  if (r.reason === 'made') return tb('no.made', { title: r.text ?? '' });
  if (r.reason !== 'invalid') return tb(`no.${r.reason}`);
  const other = [
    ...r.fields.filter((f) => f.pointer !== '/title'),
    ...r.own.filter((f) => f.pointer !== '/title' && f.pointer !== '/folder'),
  ];
  return [...new Set(other.map((f) => fieldMessage(f.messageKey)))].join(' ');
}

export function AddToBoardDialog({
  tenant,
  panel,
  onClose,
  onAdded,
}: AddToBoardDialogProps): JSX.Element {
  const api = useApi();
  const queryClient = useQueryClient();
  const tree = useBoardTree(tenant);
  const model = useMemo(
    () => (tree.data === undefined ? EMPTY_MODEL : buildModel(tree.data)),
    [tree.data],
  );
  const [adder] = useState(() => new BoardAdder(api, tenant, memoryOf(queryClient)));
  const [where, setWhere] = useState<'old' | 'new'>('old');
  const [uid, setUid] = useState<string | null>(null);
  const [title, setTitle] = useState(panel.title);
  const [name, setName] = useState('');
  const [folderUid, setFolder] = useState<string>(ROOT_FOLDER);
  const [wrong, setWrong] = useState<NotAdded | 'board' | null>(null);
  const [busy, setBusy] = useState(false);
  const isBusy = useRef(false);
  // One that was deleted since is chosen no more; a folder that was, nothing goes to.
  const board = uid === null ? undefined : model.boards.get(uid);
  const folder = parentAt(model, folderUid);
  const options = useMemo(() => folderOptions(model.areas), [model]);

  const refused = wrong === 'board' ? null : wrong;
  const nameError = at(refused?.own ?? NONE, '/title');
  const folderError = at(refused?.own ?? NONE, '/folder');
  const titleError = at(refused?.fields ?? NONE, '/title');
  const failure = wrong === 'board' ? tb('no.board') : wrong === null ? '' : whatIsWrong(wrong);

  const send = async (): Promise<void> => {
    if (isBusy.current) return;
    if (where === 'old' && board === undefined) {
      setWrong('board');
      return;
    }
    isBusy.current = true;
    setBusy(true);
    setWrong(null);
    const p = { ...panel, title };
    const r = await (where === 'old' && board !== undefined
      ? adder.add(board.uid, p)
      : adder.create(name, folderUid, p));
    isBusy.current = false;
    setBusy(false);
    if (!r.ok) {
      setWrong(r);
      // The list isn't what it was.
      const isFolderGone = r.own.some((f) => f.pointer === '/folder');
      if (isFolderGone && folder !== undefined) setFolder(areaOf(folder).uid);
      if (isFolderGone || ['gone', 'unknown', 'maybe', 'made'].includes(r.reason))
        void invalidateBoardFolders(queryClient);
      return;
    }
    queryClient.setQueryData(['board', tenant, r.board.uid], r.board);
    void invalidateBoardLists(queryClient);
    const around =
      where === 'old' && board !== undefined
        ? pathText({ ...board, title: r.board.title })
        : folder === undefined || folder.uid === ROOT_FOLDER
          ? r.board.title
          : `${pathText(folder)} / ${r.board.title}`;
    onAdded({ uid: r.board.uid, title: r.board.title, path: around });
  };

  // What was wrong is so no longer once something is changed.
  const changed = (): void => {
    setWrong(null);
  };
  /** Somebody has pressed a key or the pointer in the dialog: the search takes no focus any more. */
  const isUsed = useRef(false);
  const use = (): void => {
    isUsed.current = true;
  };
  const failureRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (failure !== '') failureRef.current?.scrollIntoView({ block: 'nearest' });
  }, [failure]);

  const boards =
    tree.data !== undefined ? (
      model.boards.size === 0 ? (
        <p className={cx(styles['notice'])}>{tb('none')}</p>
      ) : (
        <BoardPicker
          label={tb('board')}
          search={tb('find')}
          model={model}
          whole={!tree.data.truncated}
          takesFocus={() => !isUsed.current}
          value={board?.key ?? null}
          onChange={(b) => {
            setUid(b?.uid ?? null);
            changed();
          }}
        />
      )
    ) : tree.isError ? (
      <div className={cx(styles['unread'])}>
        <p role="alert">{tb('unread')}</p>
        <Button
          onPress={() => {
            void tree.refetch();
          }}
        >
          {tb('again')}
        </Button>
      </div>
    ) : (
      <p role="status" className={cx(styles['notice'])}>
        {tb('reading')}
      </p>
    );

  return (
    <ModalDialog
      title={tb('title')}
      icon="layout-dashboard"
      isOpen
      // What comes of a save must not be missed.
      onCloseRequest={() => !isBusy.current}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        aria-busy={busy}
        onKeyDownCapture={use}
        onPointerDownCapture={use}
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className={cx(styles['where'])}>
          <SegmentedControl
            label={tb('where')}
            value={where}
            options={[
              { id: 'old', label: tb('where.old') },
              { id: 'new', label: tb('where.new') },
            ]}
            onChange={(w) => {
              setWhere(w);
              changed();
            }}
          />
        </div>
        {where === 'old' ? (
          boards
        ) : (
          <>
            <TextField
              label={t('boards.name')}
              value={name}
              onChange={(v) => {
                setName(v);
                changed();
              }}
              error={nameError}
              autoComplete="off"
            />
            <Select
              label={t('boards.folder')}
              value={folderUid}
              options={options}
              onChange={(to) => {
                setFolder(to);
                changed();
              }}
              error={folderError}
            />
            {folder !== undefined && areaOf(folder).uid === PERSONAL_FOLDER && !model.private && (
              <NotPrivate />
            )}
          </>
        )}
        <TextField
          label={tb('panelTitle')}
          value={title}
          onChange={(v) => {
            setTitle(v);
            changed();
          }}
          error={titleError}
          autoComplete="off"
        />
        <p ref={failureRef} role="alert" className={cx(styles['failure'])}>
          {failure}
        </p>
        <div className={cx(styles['dialogActions'])}>
          <Button slot="close" isDisabled={busy}>
            {t('boards.cancel')}
          </Button>
          <Button variant="primary" type="submit" isDisabled={busy}>
            {tb('add')}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}
