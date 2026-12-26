/**
 * The dialogs of the board tree (#877, plan §4.5). Each stays open, with its input, on a refusal, and
 * sends once however often its button is pressed. An answer after Cancel closes nothing. The board
 * dialogs are the Boards page's.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useApi } from '../../app/providers';
import type { Board, Folder } from '../../api/types';
import { invalidateBoardFolders, invalidateBoardLists } from '../../boards/queries';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import { TextField } from '../../kit/TextField';
import { BoardDialogs } from '../../pages/boards/BoardDialogs';
import { contextSearchString } from '../../state/contextSearch';
import { useIsLeaving } from '../../state/useLeaving';
import { useTimeContext } from '../../state/useTimeContext';
import { NEW_BOARD_STATE } from '../SidebarBoards';
import type { TreeAsk } from './asks';
import { FolderGlyph } from './FolderGlyph';
import { FolderPicker } from './FolderPicker';
import {
  ancestors,
  moveBlock,
  type FolderNode,
  type ParentNode,
  type TreeModel,
  type TreeNode,
} from './model';
import { countText, refusal, tt } from './text';
import styles from './TreeDialogs.module.css';

export interface TreeDialogsProps {
  readonly ask: TreeAsk;
  readonly tenant: string;
  readonly model: TreeModel;
  /** False: the tree was cut, so its counts may be short. */
  readonly whole: boolean;
  readonly onClose: () => void;
  /** What was done, for the status line, and the folder it made. */
  readonly onDone: (text: string, made?: Folder) => void;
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

/** Where something is or goes: the folder's glyph and its path. */
function Place({ at, top }: { at: ParentNode; top: string }) {
  const path = at.kind === 'area' ? [] : [...ancestors(at), at];
  return (
    <span className={cx(styles['place'])}>
      <FolderGlyph open />
      <span>{[top, ...path.map((f) => f.title)].join(' / ')}</span>
    </span>
  );
}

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
  const parent = ask.kind === 'newFolder' ? ask.parent : ask.node.parent;
  const [name, setName] = useState(renamed?.title ?? '');
  const [error, setError] = useState({ at: '', text: '' });
  const send = async (): Promise<void> => {
    setError({ at: '', text: '' });
    try {
      const f =
        renamed === null
          ? await api.createFolder(p.tenant, name, parent.uid)
          : await api.updateFolder(p.tenant, renamed.uid, { title: name });
      if (renamed === null) p.onDone(tt('did.create', { title: f.title }), f);
      else p.onDone(tt('did.rename', { title: f.title }));
    } catch (e) {
      setError(refusal(e, parent.title));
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
        <p className={cx(styles['line'])}>
          {tt('in')} <Place at={parent} top={p.model.areas[0].title} />
        </p>
      )}
      <Failure text={error.at === '/title' ? '' : error.text} />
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

function MoveDialog({ node, p }: { node: TreeNode; p: TreeDialogsProps }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [to, setTo] = useState<ParentNode | null>(null);
  const [error, setError] = useState('');
  const send = async (): Promise<void> => {
    if (to === null) return;
    setError('');
    try {
      if (node.kind === 'board') await api.moveBoard(p.tenant, node.uid, to.uid);
      else await api.updateFolder(p.tenant, node.uid, { parent: to.uid });
      p.onDone(tt('did.move', { title: node.title, to: to.title }));
    } catch (e) {
      setError(refusal(e).text);
      throw e;
    } finally {
      void invalidateBoardFolders(queryClient);
    }
  };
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
        start={node.parent.uid}
        blocked={(f) => {
          const why = moveBlock(node, f);
          return why === null ? null : tt(`block.${why}`);
        }}
        onChange={setTo}
      />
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
      return <MoveDialog node={ask.node} p={p} />;
    case 'newBoard':
      return (
        <BoardDialogs
          open={{ kind: 'new', folder: ask.parent.uid }}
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
    default:
      return (
        <BoardDialogs
          open={{ kind: ask.kind === 'renameBoard' ? 'rename' : 'delete', board: ask.node }}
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
