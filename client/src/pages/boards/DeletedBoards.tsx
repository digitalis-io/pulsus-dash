/**
 * The deleted boards (SRF-092), for who may edit: the list of the Boards page with where each was, who deleted it and when, and
 * the way back. A board that came back keeps its row, with the way to it.
 */
import { keepPreviousData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { BoardReturned, DeletedBoard, DeletedBoardList } from '../../api/boardHistory';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { preloadRoute } from '../../app/routeModules';
import { invalidateMoved } from '../../boards/queries';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { usePageTitle } from '../../shell/PageTitle';
import { BOARD_LINK_STATE } from '../../shell/SidebarBoards';
import { FilterField } from '../../shell/tree/FilterField';
import { fold } from '../../shell/tree/filter';
import { PageNote } from '../../shell/tree/PageNote';
import { NO_NOTE, type Note } from '../../shell/tree/TreeNote';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useBoardsParams } from '../../state/useBoardsParams';
import { useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';
import { BoardTable, Line, Name, PlaceWords, When } from './BoardTable';
import styles from './BoardsBrowser.module.css';
import { BringBackDialog } from './BringBackDialog';
import { isOver, isPrivateAsked, placeOf, td, wayOf, whyNot } from './deletedText';
import { useSearchText } from './useSearchText';

interface Returned {
  readonly row: DeletedBoard;
  readonly now: BoardReturned;
}

/** What is asked for before it comes back. */
const asksFirst = (row: DeletedBoard): boolean => row.private || row.folderGone !== undefined;

function Row({
  row,
  now,
  query,
  busy,
  onBack,
}: {
  readonly row: DeletedBoard;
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
  const taken =
    row.linkOpens === undefined
      ? td('link.taken.why')
      : td('link.taken.opens', { title: row.linkOpens.title });
  const isNew = row.linkTaken || now?.linkTaken === true;
  return (
    <tr data-row="">
      <td className={cx(styles['name'])}>
        <span className={cx(styles['cell'])}>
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
          {isNew && (
            <span className={cx(styles['aside'])} title={taken}>
              {td(isBack ? 'link.new' : 'link.taken')}
            </span>
          )}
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
          isPending={busy}
          onPress={() => {
            if (isBack) void navigate(to, { state: BOARD_LINK_STATE });
            else onBack();
          }}
        >
          {td(isBack ? 'open' : asksFirst(row) ? 'back.ask' : 'back')}
        </Button>
      </td>
    </tr>
  );
}

function useDeleted(tenant: string, q: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const queryKey = ['deletedBoards', tenant, q];
  const list = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      (await api.boardHistory()).deleted(q, pageParam, signal),
    getNextPageParam: (last: DeletedBoardList) => last.nextCursor,
    // What is typed doesn't empty the page.
    placeholderData: keepPreviousData,
    // Somebody may have deleted one since.
    staleTime: 0,
  });
  return { list, again: () => void queryClient.resetQueries({ queryKey }) };
}

/** With those that came back here, in their old places. */
function rowsOf(
  items: readonly DeletedBoard[],
  back: ReadonlyMap<string, Returned>,
  query: string,
) {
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
  const { list, again } = useDeleted(tenant, params.q);
  const [back, setBack] = useState<ReadonlyMap<string, Returned>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<DeletedBoard | null>(null);
  const [note, setNote] = useState<Note<never>>(NO_NOTE);
  const endNote = useCallback(() => {
    setNote(NO_NOTE);
  }, []);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

  const done = (row: DeletedBoard, now: BoardReturned): void => {
    setBack((all) => new Map(all).set(row.uid, { row, now }));
    setNote({ text: td('done', { title: row.title, to: placeOf(row, now.place) }) });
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
      done(row, await (await api.boardHistory()).bringBack(row.uid, {}));
    } catch (e) {
      if (isPrivateAsked(e)) setAsk({ ...row, private: true });
      else setNote({ text: whyNot(e, row.title) });
      if (isOver(e)) void list.refetch();
    }
    setBusy(null);
  };

  const query = fold(params.q);
  const items = list.data?.pages.flatMap((p) => p.items);
  const rows = items === undefined ? [] : rowsOf(items, back, query);
  const isMoreFailed = list.isFetchNextPageError;
  let body;
  if (items === undefined || (list.isError && !isMoreFailed))
    body =
      list.isError && !list.isFetching ? (
        <Line text={td('failed')} label={td('again')} retry={again} />
      ) : (
        <p className={cx(pages['muted'])} aria-busy="true">
          {td('loading')}
        </p>
      );
  else if (rows.length === 0)
    body = (
      <EmptyState title={query === '' ? td('none') : td('nothing', { q: params.q })}>
        {query === '' && <p className={cx(pages['muted'])}>{td('none.hint')}</p>}
      </EmptyState>
    );
  else
    body = (
      <BoardTable
        label={td('list')}
        kind="deleted"
        heads={{ place: td('col.place'), date: td('col.at'), by: td('col.by') }}
      >
        {rows.map((row) => (
          <Row
            key={row.uid}
            row={row}
            now={back.get(row.uid)?.now}
            query={query}
            busy={busy === row.uid}
            onBack={() => void bring(row)}
          />
        ))}
      </BoardTable>
    );
  return (
    <div ref={root} className={cx(pages['page'], styles['browser'])}>
      <div className={cx(styles['bar'])}>
        <div className={cx(styles['find'])}>
          <FilterField
            ref={field}
            label={td('search')}
            hint={td('hint')}
            text={text}
            count={query === '' || items === undefined || list.hasNextPage ? null : rows.length}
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
      {ask !== null && (
        <BringBackDialog
          tenant={tenant}
          row={ask}
          onClose={() => {
            setAsk(null);
          }}
          onDone={(now) => {
            done(ask, now);
          }}
        />
      )}
    </div>
  );
}
