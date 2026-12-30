/**
 * The dialogs of the board tree (#877, plan §4.5). Each stays open, with its input, on a refusal, and
 * sends once however often its button is pressed. An answer after Cancel closes nothing. The board
 * dialogs are the Boards page's.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useApi } from '../../app/providers';
import { isApiError, PERSONAL_FOLDER, ROOT_FOLDER, type Board, type Folder } from '../../api/types';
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
import { useAnyUnsaved } from '../../state/unsaved';
import { fieldMessage } from '../../boards/fieldMessages';
import { checkBoardSpec, MAX_TITLE } from '../../boards/spec';
import { BoardDialogs } from '../../pages/boards/BoardDialogs';
import { contextSearchString } from '../../state/contextSearch';
import { useIsLeaving } from '../../state/useLeaving';
import { useTimeContext } from '../../state/useTimeContext';
import { NotPrivate } from '../NotPrivate';
import { BOARD_LINK_STATE, NEW_BOARD_STATE } from '../SidebarBoards';
import { useShellRoute } from '../useShellRoute';
import type { TreeAsk } from './asks';
import { FolderPicker } from './FolderPicker';
import {
  areaOf,
  chosen,
  FOLDER_DEPTH_MAX,
  folderOptions,
  moveBlock,
  nodeIn,
  parentAt,
  pathText,
  stands,
  type BoardNode,
  type Chosen,
  type FolderNode,
  type ParentNode,
  type TreeModel,
} from './model';
import {
  lossOf,
  lossTexts,
  movedText,
  publishCount,
  publishes,
  publishText,
  sendMove,
  shareOf,
  undoneText,
  type Answer,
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
  /** A move waits for the server, so the tree may count what stays: nothing is shown to others meanwhile. */
  readonly waiting?: boolean;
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

/** The server's question can't be answered at once: the second press of a double click is not for it. */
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

/** The server's question: what others lose, or how many boards everyone would see. `by`: the tree of then. */
type Asked = { readonly by: TreeModel } & ({ readonly loss: Loss } | { readonly shares: number });

function MoveDialog({
  ask,
  p,
}: {
  ask: Extract<TreeAsk, { kind: 'move' }>;
  p: Pick<TreeDialogsProps, 'tenant' | 'model' | 'whole' | 'waiting' | 'onClose' | 'onDone'>;
}) {
  const { model } = p;
  const api = useApi();
  const queryClient = useQueryClient();
  // What it is about, and where to, as the tree has them now: it may be read again while the dialog is open.
  const node = nodeIn(model, ask.node) ?? ask.node;
  const [at, setAt] = useState<Chosen | null>(() => {
    const first = ask.asked?.to ?? ask.to;
    return first === undefined ? null : chosen(first);
  });
  const [asked, setAsked] = useState<Asked | null>(() =>
    ask.asked !== undefined
      ? { loss: ask.asked.loss, by: model }
      : ask.shares !== undefined
        ? { shares: ask.shares, by: model }
        : null,
  );
  /** It said so to a press in this dialog. */
  const [again, setAgain] = useState(false);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (asked === null) return undefined;
    const id = window.setTimeout(() => {
      setReady(true);
    }, ANSWER_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [asked]);
  const choose = (to: ParentNode | null): void => {
    setAt(to === null ? null : chosen(to));
    setAsked(null);
    setAgain(false);
    setError('');
  };
  const to = at === null ? null : (parentAt(model, at.uid) ?? null);
  // A tree that was read since may say that the move is another one: then its question is not the server's.
  if (
    asked !== null &&
    to !== null &&
    asked.by !== model &&
    !('loss' in asked
      ? areaOf(to).personal && !areaOf(node).personal
      : publishes(node, to, model.private))
  ) {
    setAsked(null);
    setAgain(false);
  }
  // Who chose a folder in one area didn't choose the other. What the server asks is about where it is now.
  if (at !== null && (to === null || (asked === null && !stands(model, at)))) {
    choose(null);
    setError(tt('folder.left', { title: at.title, area: parentAt(model, at.area)?.title ?? '' }));
  }
  // One question at a time, and the press answers the one that is written there, nothing else.
  const loss = asked !== null && 'loss' in asked ? asked.loss : null;
  const shares = asked !== null && 'shares' in asked ? asked.shares : null;
  const shows =
    to !== null && loss === null && (shares !== null || publishes(node, to, model.private));
  const count = shares ?? publishCount(node, p.whole);
  const answer: Answer =
    loss !== null ? { confirm: true } : shows && count !== undefined ? { shares: count } : {};
  const disabled =
    to === null ||
    (asked === null && moveBlock(node, to) !== null) ||
    (asked !== null && !ready) ||
    (shows && p.waiting === true);
  const send = async (): Promise<void> => {
    if (to === null) return;
    const areas = areaOf(to) !== areaOf(node);
    setError('');
    try {
      await sendMove(api, p.tenant, node, to, answer);
      const { undoes } = ask;
      if (undoes !== undefined && to.uid === undoes.node.parent.uid) p.onDone(undoneText(undoes));
      else
        p.onDone(movedText(node, to, model.private), undefined, {
          node,
          to,
          refiled: loss !== null && (loss.filed.count > 0 || loss.filed.hidden),
        });
    } catch (e) {
      const [lost, shown] = [lossOf(e), shareOf(e)];
      if (lost !== null || shown !== null) {
        setReady(false);
        setAsked(lost !== null ? { loss: lost, by: model } : { shares: shown ?? 0, by: model });
        setAgain(true);
      } else setError(refusal(e).text);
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
        disabled={disabled}
        send={send}
        onSent={p.onClose}
        onClose={p.onClose}
      >
        <Question texts={lossTexts(loss, node, model.private)} />
        {warns(p, to) && <NotPrivate />}
        <Failure text={error} />
      </ChangeDialog>
    );
  return (
    <ChangeDialog
      title={tt('move.title', { title: node.title })}
      icon="move"
      primary={tt('move.go')}
      disabled={disabled}
      send={send}
      onSent={p.onClose}
      onClose={p.onClose}
    >
      <FolderPicker
        label={tt('move.to')}
        areas={p.model.areas}
        value={to?.uid ?? null}
        start={ask.to?.uid ?? ask.node.parent.uid}
        blocked={(f) => {
          const why = moveBlock(node, f);
          return why === null ? null : tt(`block.${why}`);
        }}
        onChange={choose}
      />
      {warns(p, to) && <NotPrivate />}
      {shows && (
        <p role="status" className={cx(styles['body'])}>
          {again ? `${tt('share.notYet')} ` : ''}
          {publishText(node, count)}
        </p>
      )}
      <Failure text={error} />
    </ChangeDialog>
  );
}

/** "Lag (copy)", within what a name may have. */
function copyName(title: string): string {
  const room = MAX_TITLE - tt('copy.name', { title: '' }).length;
  return tt('copy.name', { title: Array.from(title).slice(0, room).join('') });
}

/** A copy of the saved board, with a link of its own: no alert rule and no star goes with it. */
function CopyBoardDialog({
  node,
  p,
  onCopied,
}: {
  node: BoardNode;
  p: TreeDialogsProps;
  onCopied: (board: Board) => void;
}) {
  const { model } = p;
  const api = useApi();
  const queryClient = useQueryClient();
  const { uid: onPage } = useShellRoute();
  const unsaved = useAnyUnsaved() && onPage === node.uid;
  const [name, setName] = useState(() => copyName(node.title));
  const [folder, setFolder] = useState(() =>
    chosen(parentAt(model, node.parent.uid) ?? areaOf(node)),
  );
  const [error, setError] = useState({ at: '', text: '' });
  const toArea = (text: string): void => {
    setFolder(chosen(parentAt(model, folder.area) ?? areaOf(node)));
    setError({ at: '/folder', text });
  };
  if (!stands(model, folder)) {
    const area = parentAt(model, folder.area)?.title ?? '';
    toArea(tt('folder.left', { title: folder.title, area }));
  }
  const copied = useRef<Board | null>(null);
  const send = async (): Promise<void> => {
    setError({ at: '', text: '' });
    try {
      const head = await api.getBoard(p.tenant, node.uid);
      const spec = { ...head.spec, title: name };
      const wrong = checkBoardSpec(spec)[0];
      if (wrong !== undefined) {
        setError({
          at: wrong.pointer === '/title' ? '/title' : '',
          text: fieldMessage(wrong.messageKey),
        });
        throw new Error('not sent');
      }
      copied.current = await api.createBoard(p.tenant, spec, folder.uid);
      void invalidateBoardLists(queryClient);
    } catch (e) {
      const field = isApiError(e, 'invalid') ? e.fields[0] : undefined;
      if (field?.pointer === '/title')
        setError({ at: '/title', text: fieldMessage(field.messageKey) });
      else if (isGone(e)) {
        toArea(refusal(e).text);
        void invalidateBoardFolders(queryClient);
      } else if (isApiError(e)) setError({ at: '', text: refusal(e).text });
      throw e;
    }
  };
  return (
    <ChangeDialog
      title={tt('copy.title', { title: node.title })}
      icon="copy"
      primary={tt('copy.go')}
      send={send}
      onSent={() => {
        if (copied.current !== null) onCopied(copied.current);
      }}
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
      <Select
        label={tt('folder')}
        value={folder.uid}
        options={folderOptions(model.areas)}
        onChange={(uid) => {
          const to = parentAt(model, uid);
          if (to !== undefined) setFolder(chosen(to));
          setError({ at: '', text: '' });
        }}
        error={error.at === '/folder' ? error.text : null}
      />
      {folder.area === PERSONAL_FOLDER && !model.private && <NotPrivate />}
      {folder.area === ROOT_FOLDER && model.private && areaOf(node).personal && (
        <p role="status" className={cx(styles['body'])}>
          {tt('copy.shares')}
        </p>
      )}
      {unsaved && <p className={cx(styles['body'])}>{tt('copy.saved')}</p>}
      <Failure text={error.at === '' ? error.text : ''} />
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
    case 'copyBoard':
      return (
        <CopyBoardDialog
          node={ask.node}
          p={p}
          onCopied={(board) => {
            queryClient.setQueryData(['board', tenant, board.uid], board);
            p.onDone(tt('did.copy', { title: board.title }));
            onClose();
            go(`board/${board.uid}`, BOARD_LINK_STATE);
          }}
        />
      );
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
          open={{
            kind: 'import',
            folder: chosen(ask.parent),
            ...(ask.files === undefined ? {} : { files: ask.files }),
          }}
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
