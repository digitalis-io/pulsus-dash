/**
 * The dialogs of the board tree (#877, plan §4.5). Each stays open, with its input, on a refusal, and
 * sends once however often its button is pressed. An answer after Cancel closes nothing. The board
 * dialogs are the Boards page's.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useApi } from '../../app/providers';
import type { Board, Folder } from '../../api/types';
import {
  invalidateBoardFolders,
  invalidateBoardLists,
  invalidateMoved,
} from '../../boards/queries';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { BoardDialogs } from '../../pages/boards/BoardDialogs';
import { contextSearchString } from '../../state/contextSearch';
import { useIsLeaving } from '../../state/useLeaving';
import { useTimeContext } from '../../state/useTimeContext';
import { NotPrivate } from '../NotPrivate';
import { NEW_BOARD_STATE } from '../SidebarBoards';
import type { TreeAsk } from './asks';
import { FolderPicker } from './FolderPicker';
import {
  areaOf,
  chosen,
  FOLDER_DEPTH_MAX,
  folderOptions,
  moveBlock,
  parentAt,
  pathText,
  stands,
  type FolderNode,
  type ParentNode,
  type TreeModel,
} from './model';
import {
  lossOf,
  lossTexts,
  movedText,
  publishes,
  publishText,
  sendMove,
  undoneText,
  type Loss,
  type Moved,
} from './moves';
import { countText, isGone, refusal, tt } from './text';
import styles from './TreeDialogs.module.css';

export interface TreeDialogsProps {
  readonly ask: TreeAsk;
  readonly tenant: string;
  readonly model: TreeModel;
  /** False: the tree was cut, so its counts may be short. */
  readonly whole: boolean;
  readonly onClose: () => void;
  /** What was done, for the status line, the folder it made, and the move that Undo takes back. */
  readonly onDone: (text: string, made?: Folder, undo?: Moved) => void;
}

/** A dialog that sends one change; `send` rejects with the server's refusal. */
function ChangeDialog({
  title,
  icon,
  primary,
  disabled = false,
  send,
  onSent,
  onClose,
  children,
}: {
  title: string;
  icon: NonNullable<ModalDialogProps['icon']>;
  primary: string;
  disabled?: boolean;
  send: () => Promise<void>;
  onSent: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const change = useMutation({ mutationFn: send });
  /** At once: `isPending` follows a moment later. */
  const sent = useRef(false);
  const go = (): void => {
    if (sent.current || disabled) return;
    sent.current = true;
    // These two run only while the dialog is there.
    change.mutate(undefined, {
      onSuccess: onSent,
      onError: () => {
        sent.current = false;
      },
    });
  };
  return (
    <ModalDialog
      title={title}
      icon={icon}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        {children}
        <div className={cx(styles['actions'])}>
          <Button onPress={onClose}>{tt('cancel')}</Button>
          <Button variant="primary" onPress={go} isDisabled={change.isPending || disabled}>
            {primary}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}

function Failure({ text }: { text: string }) {
  return (
    <p role="alert" className={cx(styles['failure'])}>
      {text}
    </p>
  );
}

/** A folder or board goes to Personal, which isn't private yet. */
const warns = (p: Pick<TreeDialogsProps, 'model'>, to: ParentNode | null): boolean =>
  to !== null && areaOf(to).personal && !p.model.private;

function FolderNameDialog({
  ask,
  p,
}: {
  ask: Extract<TreeAsk, { kind: 'newFolder' | 'renameFolder' }>;
  p: TreeDialogsProps;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const renamed = ask.kind === 'renameFolder' ? ask.node : null;
  const from = ask.kind === 'newFolder' ? ask.parent : ask.node.parent;
  const [parent, setParent] = useState<ParentNode>(from);
  const [name, setName] = useState(renamed?.title ?? '');
  const [error, setError] = useState({ at: '', text: '' });
  // What it was chosen as is gone: the folder goes to the top level of the same area.
  if (renamed === null && !stands(p.model, chosen(parent))) {
    const area = areaOf(parent);
    setParent(area);
    setError({ at: '/parent', text: tt('folder.left', { title: parent.title, area: area.title }) });
  }
  const send = async (): Promise<void> => {
    setError({ at: '', text: '' });
    try {
      const f =
        renamed === null
          ? await api.createFolder(p.tenant, name, parent.uid)
          : await api.updateFolder(p.tenant, renamed.uid, { title: name });
      // By the name it was asked by: the server's answer for the top level is the area's.
      if (renamed === null)
        p.onDone(tt('did.create', { title: f.title }), { ...f, parent: parent.uid });
      else p.onDone(tt('did.rename', { title: f.title }));
    } catch (e) {
      const refused = refusal(e, parent.title);
      setError(refused);
      // Its folder is gone: the next try goes to the top level of the same area.
      if (isGone(e)) setParent(areaOf(parent));
      throw e;
    } finally {
      void invalidateBoardFolders(queryClient);
    }
  };
  return (
    <ChangeDialog
      title={tt(renamed === null ? 'folder.new' : 'folder.rename')}
      icon={renamed === null ? 'plus' : 'pencil'}
      primary={tt(renamed === null ? 'create' : 'save')}
      send={send}
      onSent={p.onClose}
      onClose={p.onClose}
    >
      <TextField
        label={tt('name')}
        value={name}
        onChange={setName}
        error={error.at === '/title' ? error.text : null}
        autoFocus
        autoComplete="off"
      />
      {renamed === null && (
        <Select
          label={tt('folder')}
          value={parent.uid}
          options={folderOptions(p.model.areas).map((o) => ({
            ...o,
            disabled: (p.model.folders.get(o.id)?.level ?? 0) >= FOLDER_DEPTH_MAX,
          }))}
          onChange={(uid) => {
            const to = parentAt(p.model, uid);
            if (to !== undefined) setParent(to);
            setError({ at: '', text: '' });
          }}
          error={error.at === '/parent' ? error.text : null}
        />
      )}
      {renamed === null && warns(p, parent) && <NotPrivate />}
      <Failure text={error.at === '' ? error.text : ''} />
    </ChangeDialog>
  );
}

function DeleteFolderDialog({ node, p }: { node: FolderNode; p: TreeDialogsProps }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  // As it was when asked, while the dialog closes and the tree no longer has it.
  const now = p.model.folders.get(node.uid) ?? node;
  const to = now.parent.title;
  const boards = now.items.filter((n) => n.kind === 'board').length;
  const folders = now.items.length - boards;
  const what = countText(boards, folders);
  const rules = useQuery({
    queryKey: ['folderRules', node.uid],
    queryFn: ({ signal }) => api.listAlertRules({ folder: node.uid }, signal),
  });
  const kept = (rules.data?.facets.linked ?? 0) + (rules.data?.facets.standalone ?? 0);
  const send = async (): Promise<void> => {
    setError('');
    try {
      const d = await api.deleteFolder(p.tenant, node.uid);
      const moved = countText(d.boards, d.folders);
      p.onDone(
        moved === ''
          ? tt('did.deleteEmpty', { title: node.title })
          : tt('did.delete', { title: node.title, what: moved, to }),
      );
    } catch (e) {
      setError(refusal(e, to).text);
      throw e;
    } finally {
      void invalidateBoardFolders(queryClient);
    }
  };
  return (
    <ChangeDialog
      title={tt('folder.delete')}
      icon="trash-2"
      primary={tt('folder.delete')}
      send={send}
      onSent={p.onClose}
      onClose={p.onClose}
    >
      <p className={cx(styles['body'])}>
        <strong>{tt('delete.ask', { title: node.title })}</strong>{' '}
        {!p.whole
          ? tt('delete.unknown', { to })
          : what === ''
            ? tt('delete.empty')
            : tt('delete.moves', {
                what: tt(now.items.length === 1 ? 'moves.one' : 'moves.many', { what }),
                to,
              })}{' '}
        {tt('delete.kept')}
      </p>
      {kept > 0 && (
        <p className={cx(styles['line'])}>
          {kept === 1 ? tt('rules.one') : tt('rules.many', { n: kept })}
        </p>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}

/** The question can't be answered at once: the second press of a double click is not for it. */
const ANSWER_MS = 400;

/** What others lose by the move, once the server has asked. It takes the focus: a second Enter sends nothing. */
function Question({ texts }: { texts: readonly string[] }) {
  const focus = useCallback((el: HTMLDivElement | null): void => {
    el?.focus();
  }, []);
  return (
    <div ref={focus} tabIndex={-1} className={cx(styles['question'])} data-move-question="">
      {texts.map((text) => (
        <p key={text} className={cx(styles['body'])}>
          {text}
        </p>
      ))}
    </div>
  );
}

function MoveDialog({
  ask,
  p,
}: {
  ask: Extract<TreeAsk, { kind: 'move' }>;
  p: Pick<TreeDialogsProps, 'tenant' | 'model' | 'whole' | 'onClose' | 'onDone'>;
}) {
  const { node } = ask;
  const api = useApi();
  const queryClient = useQueryClient();
  const [to, setTo] = useState<ParentNode | null>(ask.asked?.to ?? ask.to ?? null);
  const [loss, setLoss] = useState<Loss | null>(ask.asked?.loss ?? null);
  const [error, setError] = useState('');
  // As it is now: boards may come and go while the dialog is open.
  const now = (node.kind === 'folder' ? p.model.folders.get(node.uid) : undefined) ?? node;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (loss === null) return undefined;
    const id = window.setTimeout(() => {
      setReady(true);
    }, ANSWER_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [loss]);
  const send = async (): Promise<void> => {
    if (to === null) return;
    const areas = areaOf(to) !== areaOf(node);
    setError('');
    try {
      await sendMove(api, p.tenant, node, to, loss !== null);
      const { undoes } = ask;
      if (undoes !== undefined && to.uid === undoes.node.parent.uid) p.onDone(undoneText(undoes));
      else
        p.onDone(movedText(node, to, p.model.private), undefined, {
          node,
          to,
          refiled: loss !== null && (loss.filed.count > 0 || loss.filed.hidden),
        });
    } catch (e) {
      const asked = lossOf(e);
      if (asked === null) setError(refusal(e).text);
      else setLoss(asked);
      throw e;
    } finally {
      void invalidateMoved(queryClient, areas);
    }
  };
  if (loss !== null && to !== null)
    return (
      <ChangeDialog
        title={tt('move.ask', { title: node.title, to: pathText(to) })}
        icon="move"
        primary={tt('move.confirm')}
        disabled={!ready}
        send={send}
        onSent={p.onClose}
        onClose={p.onClose}
      >
        <Question texts={lossTexts(loss, node, p.model.private)} />
        {warns(p, to) && <NotPrivate />}
        <Failure text={error} />
      </ChangeDialog>
    );
  return (
    <ChangeDialog
      title={tt('move.title', { title: node.title })}
      icon="move"
      primary={tt('move.go')}
      disabled={to === null}
      send={send}
      onSent={p.onClose}
      onClose={p.onClose}
    >
      <FolderPicker
        label={tt('move.to')}
        areas={p.model.areas}
        value={to?.uid ?? null}
        start={ask.to?.uid ?? node.parent.uid}
        blocked={(f) => {
          const why = moveBlock(node, f);
          return why === null ? null : tt(`block.${why}`);
        }}
        onChange={setTo}
      />
      {warns(p, to) && <NotPrivate />}
      {to !== null && publishes(node, to, p.model.private) && (
        <p role="status" className={cx(styles['body'])}>
          {publishText(now, p.whole)}
        </p>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}

export function TreeDialogs(p: TreeDialogsProps) {
  const { ask, tenant, onClose } = p;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { search } = useTimeContext();
  const isLeaving = useIsLeaving();
  const go = (path: string, state?: unknown): void => {
    void navigate(
      { pathname: `/t/${tenant}/${path}`, search: contextSearchString(search) },
      { state },
    );
  };
  switch (ask.kind) {
    case 'newFolder':
    case 'renameFolder':
      return <FolderNameDialog ask={ask} p={p} />;
    case 'deleteFolder':
      return <DeleteFolderDialog node={ask.node} p={p} />;
    case 'move':
      return <MoveDialog ask={ask} p={p} />;
    case 'newBoard':
      return (
        <BoardDialogs
          open={{ kind: 'new', folder: chosen(ask.parent) }}
          tenant={tenant}
          onClose={onClose}
          onCreated={(board: Board) => {
            queryClient.setQueryData(['board', tenant, board.uid], board);
            void invalidateBoardLists(queryClient);
            onClose();
            go(`board/${board.uid}`, NEW_BOARD_STATE);
          }}
        />
      );
    case 'import':
      return (
        <BoardDialogs
          open={{ kind: 'import', folder: chosen(ask.parent) }}
          tenant={tenant}
          onClose={onClose}
        />
      );
    default:
      return (
        <BoardDialogs
          open={{
            kind:
              ask.kind === 'renameBoard'
                ? 'rename'
                : ask.kind === 'deleteBoard'
                  ? 'delete'
                  : 'report',
            board: ask.node,
          }}
          tenant={tenant}
          onClose={onClose}
          onGone={() => {
            void invalidateBoardLists(queryClient);
            p.onDone(tt('gone'));
            onClose();
          }}
          onDeleted={() => {
            // The page of a deleted board has nothing to show. The answer may come long after the
            // dialog closed: the page that is open now decides.
            if (!isLeaving(`/t/${tenant}/board/${ask.node.uid}`)) go('boards');
          }}
        />
      );
  }
}
