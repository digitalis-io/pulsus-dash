/**
 * The deleted boards (SRF-092), for who may edit: the list of the Boards page with where each was, who deleted it and when, and
 * the way back. A board that came back keeps its row, with the way to it.
 */
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState, type FocusEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import type { BoardReturned, DeletedBoard, DeletedBoardList } from '../../api/boardHistory';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { preloadRoute } from '../../app/routeModules';
import { invalidateBoardFolders, invalidateMoved } from '../../boards/queries';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { usePageTitle } from '../../shell/PageTitle';
import { BOARD_LINK_STATE } from '../../shell/SidebarBoards';
import { FilterField } from '../../shell/tree/FilterField';
import { fold } from '../../shell/tree/filter';
import { focusLost, useAfterDialog } from '../../shell/tree/focusLost';
import { PageNote } from '../../shell/tree/PageNote';
import { refusal, tt } from '../../shell/tree/text';
import { NO_NOTE, type Note } from '../../shell/tree/TreeNote';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useBoardsParams } from '../../state/useBoardsParams';
import { useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';
import { BoardTable, Line, Name, PlaceWords, When } from './BoardTable';
import styles from './BoardsBrowser.module.css';
import { BringBackDialog } from './BringBackDialog';
import { isFolderRefused, isOver, isPrivateAsked, placeOf, td, wayOf, whyNot } from './deletedText';
import { useSearchText } from './useSearchText';

interface Returned {
  readonly row: DeletedBoard;
  readonly now: BoardReturned;
}

/** What is asked for before it comes back. */
const asksFirst = (row: DeletedBoard): boolean => row.private || row.folderGone !== undefined;

function Row({
  row,
  index,
  now,
  query,
  busy,
  onBack,
}: {
  readonly row: DeletedBoard;
  readonly index: number;
  /** It is back. */
  readonly now: BoardReturned | undefined;
  /** Folded. */
  readonly query: string;
  readonly busy: boolean;
  readonly onBack: () => void;
}) {
  const { tenant } = useShellRoute();
  const { search, timeZone } = useTimeContext();
  const navigate = useNavigate();
  const isBack = now !== undefined;
  const to = {
    pathname: `/t/${tenant}/board/${row.uid}${isBack ? '' : '/history'}`,
    search: contextSearchString(search),
  };
  const preload = (): void => {
    preloadRoute(isBack ? 'board' : 'boardHistory');
  };
  const isNew = row.linkTaken || now?.linkTaken === true;
  const other = row.linkOpens?.title;
  const taken =
    other === undefined
      ? td(isBack ? 'link.new' : 'link.taken')
      : td(isBack ? 'link.new.by' : 'link.taken.by', { title: other });
  const what = td(isBack ? 'open' : asksFirst(row) ? 'back.ask' : 'back');
  return (
    <tr data-row={index}>
      <td className={cx(styles['name'])}>
        <span className={cx(styles['cell'])}>
          <span className={cx(styles['named'])}>
            <Icon name="layout-dashboard" className={cx(styles['board'])} />
            <Link
              to={to}
              state={BOARD_LINK_STATE}
              className={cx(pages['rowLink'], styles['link'])}
              title={row.title}
              onPointerEnter={preload}
              onFocus={preload}
            >
              <Name title={row.title} query={query} />
            </Link>
          </span>
          {isNew && <span className={cx(styles['aside'])}>{taken}</span>}
          {row.private && !isBack && <span className={cx(styles['aside'])}>{td('private')}</span>}
        </span>
      </td>
      <td className={cx(styles['place'])}>
        <span className={cx(styles['was'])}>
          {isBack && <span className={cx(styles['aside'])}>{td('place.back')}</span>}
          <span
            className={cx(styles['way'])}
            title={placeOf(row, now?.place ?? row.folderGone ?? row.place)}
          >
            <PlaceWords
              personal={row.area === 'personal'}
              way={wayOf(row, now?.place ?? row.folderGone ?? row.place)}
            />
          </span>
          {row.folderGone !== undefined && !isBack && (
            <span className={cx(styles['aside'])}>{td('place.gone')}</span>
          )}
        </span>
      </td>
      <td className={cx(styles['date'])}>
        <When ms={Date.parse(row.deletedAt)} timeZone={timeZone} />
      </td>
      <td className={cx(styles['by'])}>{row.deletedBy?.name}</td>
      <td className={cx(styles['actions'])}>
        <Button
          aria-label={td('button', { what, title: row.title })}
          isPending={busy}
          onPress={() => {
            if (isBack) void navigate(to, { state: BOARD_LINK_STATE });
            else onBack();
          }}
        >
          {what}
        </Button>
      </td>
    </tr>
  );
}

function useDeleted(tenant: string, q: string, isWanted: boolean) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ['deletedBoards', tenant, q],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      (await api.boardHistory()).deleted(q, pageParam, signal),
    getNextPageParam: (last: DeletedBoardList) => last.nextCursor,
    enabled: isWanted,
    // Somebody may have deleted one since, or brought one back.
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
}
type Read = ReturnType<typeof useDeleted>;

const itemsOf = (read: Read): readonly DeletedBoard[] | undefined =>
  read.data?.pages.flatMap((p) => p.items);

/** As the server compares: the case of ASCII letters alone. */
const asServer = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * What is found: the server's answer, and of what the page has already those whose accents the server doesn't look past, as on
 * the Boards page. Until the answer is there, all of the page's own. Undefined: nothing is known yet.
 */
function foundOf(all: Read, found: Read, q: string): readonly DeletedBoard[] | undefined {
  const own = itemsOf(all)?.filter((r) => fold(r.title).includes(fold(q)));
  const answer = itemsOf(found);
  if (answer === undefined) return own;
  const there = new Set(answer.map((r) => r.uid));
  const more = own?.filter((r) => !there.has(r.uid) && !asServer(r.title).includes(asServer(q)));
  return [...answer, ...(more ?? [])];
}

/** It came back here, and wasn't deleted again since. */
const isStill = (b: Returned | undefined, row: DeletedBoard): b is Returned =>
  b?.row.deletedAt === row.deletedAt;

/** With those that came back here, in their old places. */
function rowsOf(
  items: readonly DeletedBoard[],
  back: ReadonlyMap<string, Returned>,
  query: string,
): readonly DeletedBoard[] {
  const there = new Set(items.map((r) => r.uid));
  const more = [...back.values()]
    .map((b) => b.row)
    .filter((r) => !there.has(r.uid) && fold(r.title).includes(query));
  return [...items, ...more].sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
}

export function DeletedBoards() {
  usePageTitle(t('boards.deleted'));
  const { tenant } = useShellRoute();
  const api = useApi();
  const queryClient = useQueryClient();
  const { params, set } = useBoardsParams();
  const { text, type, flush } = useSearchText(params, set);
  const { q } = params;
  const all = useDeleted(tenant, '', true);
  const found = useDeleted(tenant, q, q !== '');
  const list = q === '' ? all : found;
  const again = (): void => {
    void queryClient.resetQueries({ queryKey: ['deletedBoards', tenant, q] });
  };
  const [back, setBack] = useState<ReadonlyMap<string, Returned>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<DeletedBoard | null>(null);
  const [note, setNote] = useState<Note<never>>(NO_NOTE);
  const endNote = useCallback(() => {
    setNote(NO_NOTE);
  }, []);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

  /** The search and the list of all: a row may be of either. */
  const reread = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['deletedBoards', tenant] });
  };

  const done = (row: DeletedBoard, now: BoardReturned, left = ''): void => {
    setBack((all) => new Map(all).set(row.uid, { row, now }));
    const text = td('done', { title: row.title, to: placeOf(row, now.place) });
    setNote({ text: left === '' ? text : `${text}. ${left}` });
    // Alert rules are linked to it again.
    void invalidateMoved(queryClient, true);
  };
  const bring = async (row: DeletedBoard): Promise<void> => {
    if (asksFirst(row)) {
      setAsk(row);
      return;
    }
    if (busy !== null) return;
    setBusy(row.uid);
    try {
      done(row, await (await api.boardHistory()).bringBack(row.uid, { folder: row.folder }));
    } catch (e) {
      if (isPrivateAsked(e)) setAsk({ ...row, private: true });
      else if (isFolderRefused(e)) {
        // Its folder went since the row was read: it asks where to when it is read again.
        setNote({ text: refusal(e).text });
        void invalidateBoardFolders(queryClient);
      } else setNote({ text: whyNot(e, row.title) });
      if (isOver(e)) reread();
    }
    setBusy(null);
  };

  /** The row that has the focus: when it goes, the one in its place takes it, else the search. */
  const held = useRef<number | null>(null);
  const focusNear = (i: number): void => {
    const links = [...(root.current?.querySelectorAll<HTMLElement>('[data-row] a') ?? [])];
    (links[Math.min(i, links.length - 1)] ?? field.current)?.focus();
  };
  useLayoutEffect(() => {
    if (held.current !== null && focusLost()) focusNear(held.current);
  });
  const onFocus = (e: FocusEvent): void => {
    // A dialog's comes here too, by way of React.
    if (!e.currentTarget.contains(e.target)) return;
    const row = e.target.closest<HTMLElement>('[data-row]');
    held.current = row === null ? null : Number(row.dataset['row']);
  };
  const onBlur = (e: FocusEvent): void => {
    // An element that is taken out of the page sends none.
    if (document.activeElement !== e.target) held.current = null;
  };
  /** The row whose dialog is open. */
  const asked = useRef(0);
  const afterDialog = useAfterDialog();

  const query = fold(q);
  const items = q === '' ? itemsOf(all) : foundOf(all, found, q);
  const rows = items === undefined ? [] : rowsOf(items, back, query);
  /** As it is read now: its folder may have gone while the dialog is open. */
  const now = items?.find((r) => r.uid === ask?.uid && r.deletedAt === ask.deletedAt);
  const asksFor =
    now === undefined ? ask : { ...now, private: now.private || ask?.private === true };
  const isMoreFailed = list.isFetchNextPageError;
  const isFailed = list.isError && !isMoreFailed;
  const isAnswered = list.data !== undefined;
  let body;
  if (rows.length === 0)
    body = isFailed ? null : !isAnswered ? (
      <p className={cx(pages['muted'])} aria-busy="true">
        {td('loading')}
      </p>
    ) : (
      <EmptyState title={q === '' ? td('none') : td('nothing', { q })}>
        {q === '' ? (
          <p className={cx(pages['muted'])}>{td('none.hint')}</p>
        ) : (
          all.hasNextPage && <p className={cx(pages['muted'])}>{tt('page.nothingAccents')}</p>
        )}
      </EmptyState>
    );
  else
    body = (
      <div className={cx(styles['room'])}>
        <BoardTable
          label={td('list')}
          kind="deleted"
          heads={{ place: td('col.place'), date: td('col.at'), by: td('col.by') }}
        >
          {rows.map((row, i) => {
            const was = back.get(row.uid);
            return (
              <Row
                key={row.uid}
                row={row}
                index={i}
                now={isStill(was, row) ? was.now : undefined}
                query={query}
                busy={busy === row.uid}
                onBack={() => {
                  asked.current = i;
                  void bring(row);
                }}
              />
            );
          })}
        </BoardTable>
      </div>
    );
  return (
    <div
      ref={root}
      role="presentation"
      className={cx(pages['page'], styles['browser'])}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <div className={cx(styles['bar'])}>
        <div className={cx(styles['find'])}>
          <FilterField
            ref={field}
            label={td('search')}
            hint={td('hint')}
            text={text}
            count={q === '' || !isAnswered || isFailed || list.hasNextPage ? null : rows.length}
            onText={type}
            onClear={() => {
              type('');
              field.current?.focus();
            }}
            onDown={() => {
              root.current?.querySelector<HTMLElement>('[data-row] a')?.focus();
            }}
            onEnter={() => void flush()}
            onLeft={() => void flush()}
          />
        </div>
      </div>
      {isFailed &&
        (list.isFetching && !isAnswered && rows.length === 0 ? null : (
          <Line text={td('failed')} label={td('again')} retry={reread} />
        ))}
      {body}
      {isMoreFailed ? (
        <Line
          text={td(isApiError(list.error, 'invalid') ? 'older.changed' : 'older.failed')}
          label={td('again')}
          retry={isApiError(list.error, 'invalid') ? again : () => void list.fetchNextPage()}
        />
      ) : (
        list.hasNextPage &&
        !list.isError && (
          <p className={cx(styles['line'])}>
            <Button isPending={list.isFetchingNextPage} onPress={() => void list.fetchNextPage()}>
              {td('older')}
            </Button>
          </p>
        )
      )}
      <PageNote note={note} onUndo={endNote} onEnd={endNote} />
      {ask !== null && asksFor !== null && (
        <BringBackDialog
          tenant={tenant}
          row={asksFor}
          onClose={() => {
            setAsk(null);
            afterDialog(() => {
              if (focusLost()) focusNear(asked.current);
            });
          }}
          onOver={reread}
          onLeft={(text) => {
            setNote({ text });
          }}
          onDone={(now, left) => {
            done(ask, now, left);
          }}
        />
      )}
    </div>
  );
}
