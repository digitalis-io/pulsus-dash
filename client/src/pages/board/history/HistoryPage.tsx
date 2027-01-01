/**
 * The history of a board (SRF-023): its versions newest first, with who, when, the note and what changed in plain
 * words; the saves that one person made in a row are one row that opens, and moves, deletions and returns
 * stand between them. Shown by day.
 */
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  isUnanswered,
  type BoardVersionInfo,
  type BoardVersionList,
} from '../../../api/boardHistory';
import { BoardConflictError, isApiError, type SaveResult } from '../../../api/types';
import { useCan } from '../../../app/can';
import { preloadRoute } from '../../../app/routeModules';
import { useApi, useSession } from '../../../app/providers';
import { invalidateMoved } from '../../../boards/queries';
import { formatDate, formatDayMonth } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { LoadFailed } from '../../../kit/LoadFailed';
import { usePageTitle } from '../../../shell/PageTitle';
import { focusLost, useAfterDialog } from '../../../shell/tree/focusLost';
import { PageNote } from '../../../shell/tree/PageNote';
import { NO_NOTE, type Note } from '../../../shell/tree/TreeNote';
import { AreaGlyph } from '../../../shell/tree/FolderGlyph';
import { contextSearchString } from '../../../state/contextSearch';
import { useClock, useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import { rowsOf, timeOf, writtenInPersonal, type Row, type Span } from './fold';
import styles from './History.module.css';
import { EventRow, SavesRow, VersionRow, type RowContext } from './HistoryRows';
import { RestoreDialog, type Head } from './RestoreDialog';
import { listed, tbh } from './text';

/** So many gaps are named; of more it says "some versions". */
const SPANS_MAX = 4;
const HOUR = 3_600_000;

/** The day before the one of `now`: a day has 23 to 25 hours. */
function dayBefore(now: number, dayOf: (ms: number) => string): string {
  const today = dayOf(now);
  for (let h = 1; h < 26; h++) if (dayOf(now - h * HOUR) !== today) return dayOf(now - h * HOUR);
  return '';
}

/** "Versions 1 and 2", "Versions 1 to 5 and 7". */
function which(all: readonly Span[]): string {
  const [first] = all;
  if (all.length > SPANS_MAX || first === undefined) return tbh('private.some');
  if (isOne(all)) return tbh('version', { n: first[0] });
  const names = all.flatMap(([a, b]) =>
    b - a < 2 ? (a === b ? [String(a)] : [String(a), String(b)]) : [tbh('span', { a, b })],
  );
  return tbh('versions', { which: listed(names) });
}
const isOne = (all: readonly Span[]): boolean => all.length === 1 && all[0]?.[0] === all[0]?.[1];

function InPersonal({ mine, hidden }: ReturnType<typeof writtenInPersonal>): JSX.Element | null {
  const lines = (
    [
      ['mine', mine],
      ['hidden', hidden],
    ] as const
  ).filter(([, all]) => all.length > 0);
  if (lines.length === 0) return null;
  return (
    <>
      {lines.map(([whose, all]) => (
        <p key={whose} className={cx(styles['end'])}>
          <AreaGlyph personal />
          {tbh(isOne(all) ? `private.${whose}.one` : `private.${whose}`, { which: which(all) })}
        </p>
      ))}
    </>
  );
}

interface Day {
  readonly day: string;
  readonly rows: readonly Row[];
}
function byDay(rows: readonly Row[], dayOf: (ms: number) => string): readonly Day[] {
  const out: { day: string; rows: Row[] }[] = [];
  for (const r of rows) {
    const day = dayOf(timeOf(r));
    const last = out.at(-1);
    if (last?.day === day) last.rows.push(r);
    else out.push({ day, rows: [r] });
  }
  return out;
}

function useHistory(tenant: string, uid: string) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ['boardHistory', tenant, uid],
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ signal, pageParam }) =>
      (await api.boardHistory()).list(uid, pageParam, signal),
    getNextPageParam: (last: BoardVersionList) =>
      last.more ? last.items.at(-1)?.version : undefined,
    // Somebody may have saved since.
    staleTime: 0,
  });
}

/** A restore that can be taken back: the board that it made, and the version that was live before. */
interface Restored {
  readonly etag: string;
  readonly before: number;
}

/** The version whose dialog is open, what the line at the foot says, and Undo: a restore of the version before. */
function useRestore(tenant: string, uid: string, onLost: () => void) {
  const api = useApi();
  const queryClient = useQueryClient();
  const mayWrite = useCan('board.write');
  const [asked, setAsked] = useState<{ version: BoardVersionInfo; head: Head } | null>(null);
  const [note, setNote] = useState<Note<Restored>>(NO_NOTE);
  const endNote = useCallback(() => {
    setNote(NO_NOTE);
  }, []);
  const done = ({ board: b, changed }: SaveResult, from: number, before?: number): void => {
    const text = changed
      ? tbh('restored.done', { n: b.version, from })
      : tbh('restored.same', { n: from });
    setNote(changed && before !== undefined ? { text, undo: { etag: b.etag, before } } : { text });
  };
  const undo = async ({ etag, before: n }: Restored): Promise<void> => {
    endNote();
    // The button had the focus, and goes.
    onLost();
    try {
      const r = await (await api.boardHistory()).restore(uid, n, etag, {});
      queryClient.setQueryData(['board', tenant, uid], r.board);
      done(r, n);
    } catch (e) {
      const id =
        e instanceof BoardConflictError
          ? 'undo.late'
          : isUnanswered(e)
            ? 'undo.unsure'
            : 'undo.failed';
      setNote({ text: tbh(id, { n }) });
    }
    void invalidateMoved(queryClient, true);
  };
  return { mayWrite, asked, setAsked, note, endNote, done, undo };
}

export function HistoryPage({ uid, tenant }: { readonly uid: string; readonly tenant: string }) {
  usePageTitle(tbh('title'));
  const q = useHistory(tenant, uid);
  const { refetch } = q;
  // While it reads, the library doesn't tell which way the last failed read went.
  const [isOld, setOld] = useState(false);
  if (!q.isFetching && isOld !== q.isRefetchError) setOld(q.isRefetchError);
  const { search, timeZone, manualEpoch, anchorMs } = useTimeContext();
  const clock = useClock();
  const navigate = useNavigate();
  const here = useLocation();
  const address = here.search;
  /** Set when it was opened from a list: then the board opens as from there, at its saved time. */
  const cameBy: unknown = here.state;
  const self = useSession().user.id;
  const heading = useId();
  /** The runs that are open, by a version that is in them: a run may grow at either end. */
  const [runs, setRuns] = useState<ReadonlySet<number>>(new Set());
  /** The versions whose changes show in full. */
  const [whole, setWhole] = useState<ReadonlySet<number>>(new Set());

  const refreshed = useRef(manualEpoch);
  useEffect(() => {
    if (refreshed.current === manualEpoch) return;
    refreshed.current = manualEpoch;
    void refetch();
  }, [manualEpoch, refetch]);

  const notice = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  /** Try again goes once it has worked: the list takes the focus from it. */
  const readAgain = async (): Promise<void> => {
    const { isError } = await refetch();
    if (!isError && notice.current?.contains(document.activeElement) === true)
      card.current?.focus();
  };

  const restore = useRestore(tenant, uid, () => {
    card.current?.focus();
  });
  /** A version was restored from its row, which may go into a fold once the list is read again. */
  const hasRestored = useRef(false);
  const afterDialog = useAfterDialog();

  const read = q.data?.pages;
  useEffect(() => {
    if (!hasRestored.current) return;
    hasRestored.current = false;
    afterDialog(() => {
      if (focusLost()) card.current?.focus();
    });
  }, [read, afterDialog]);
  const now = Math.max(clock.now(), anchorMs);
  const shown = useMemo(() => {
    const head = read?.[0]?.board;
    if (read === undefined || head === undefined) return null;
    const dayOf = (ms: number): string => formatDate(ms, timeZone);
    const versions = read.flatMap((p) => p.items);
    const events = read.flatMap((p) => p.events);
    const more = read.at(-1)?.more === true;
    return {
      head,
      days: byDay(rowsOf(versions, events, head.version, dayOf), dayOf),
      personal: writtenInPersonal(versions, head.version, more),
    };
  }, [read, timeZone]);

  // Also of a list that is there: what is gone, or may no longer be seen, isn't shown from memory.
  const isGone = isApiError(q.error, 'notFound');
  if (shown === null || isGone) {
    if (!q.isError)
      return (
        <p className={cx(pages['muted'])} aria-busy="true">
          {tbh('loading')}
        </p>
      );
    if (isGone)
      return (
        <div className={cx(pages['page'])}>
          <p className={cx(pages['muted'])} role="alert">
            {tbh('missing')}
          </p>
          <p className={cx(pages['muted'])}>
            <Link
              to={{ pathname: `/t/${tenant}/boards`, search: contextSearchString(search) }}
              className={cx(pages['link'])}
            >
              {tbh('allBoards')}
            </Link>
          </p>
        </div>
      );
    const retry = (): void => {
      void refetch();
    };
    return (
      <LoadFailed load={{ busy: q.isFetching, again: q.errorUpdateCount > 1, retry }}>
        {tbh('failed')}
      </LoadFailed>
    );
  }

  const { head, days, personal } = shown;
  const dayOf = (ms: number): string => formatDate(ms, timeZone);
  const today = dayOf(now);
  const yesterday = dayBefore(now, dayOf);
  const dayName = ({ day, rows: [first] }: Day): string => {
    if (day === today) return tbh('today');
    if (day === yesterday) return tbh('yesterday');
    return first !== undefined && day.slice(-4) === today.slice(-4)
      ? formatDayMonth(timeOf(first), timeZone)
      : day;
  };
  const row: RowContext = {
    self,
    live: head.deleted ? null : head.version,
    now,
    timeZone,
    isOpen: (saves) => saves.some((v) => runs.has(v.version)),
    toggle: (saves) => {
      const rest = [...runs].filter((n) => !saves.some((v) => v.version === n));
      const [newest] = saves;
      const opens = rest.length === runs.size && newest !== undefined;
      setRuns(new Set(opens ? [...rest, newest.version] : rest));
    },
    isWhole: (v) => whole.has(v.version),
    toggleWhole: (v) => {
      const next = new Set(whole);
      if (!next.delete(v.version)) next.add(v.version);
      setWhole(next);
    },
    onRestore:
      head.deleted || !restore.mayWrite
        ? null
        : (version) => {
            restore.setAsked({ version, head });
          },
  };
  const { asked } = restore;
  return (
    <div className={cx(pages['page'], styles['page'])}>
      <div className={cx(styles['bar'])}>
        <p className={cx(styles['say'])}>{tbh(head.deleted ? 'deleted' : 'about')}</p>
        {!head.deleted && (
          <Button
            onHoverStart={() => {
              preloadRoute('board');
            }}
            onPress={() => {
              void navigate(
                { pathname: `/t/${tenant}/board/${uid}`, search: address },
                { state: cameBy },
              );
            }}
          >
            <Icon name="layout-dashboard" />
            {tbh('open')}
          </Button>
        )}
      </div>
      {isOld && (
        <div ref={notice} className={cx(styles['old'])}>
          <span className={StateEncoding.degraded.className} aria-hidden="true">
            {StateEncoding.degraded.glyph}
          </span>
          {q.isFetching ? <p role="status">{tbh('loading')}</p> : <p role="alert">{tbh('old')}</p>}
          <Button
            onPress={() => {
              if (!q.isFetching) void readAgain();
            }}
          >
            {tbh('again')}
          </Button>
        </div>
      )}
      <section ref={card} tabIndex={-1} className={cx(styles['card'])} aria-label={tbh('list')}>
        {days.map((d, i) => (
          <div key={d.day} role="group" aria-labelledby={`${heading}${String(i)}`}>
            <h2 id={`${heading}${String(i)}`} className={cx(styles['day'])}>
              {dayName(d)}
            </h2>
            <ol className={cx(styles['rows'])}>
              {d.rows.map((r) =>
                r.kind === 'event' ? (
                  <EventRow key={`e${r.event.at}${r.event.kind}`} event={r.event} context={row} />
                ) : r.kind === 'saves' ? (
                  <SavesRow key={keyOfRun(r.saves)} saves={r.saves} context={row} />
                ) : (
                  <VersionRow key={r.version.version} version={r.version} context={row} />
                ),
              )}
            </ol>
          </div>
        ))}
        {/* Older ones would only seem to mend a list that is old. */}
        {q.hasNextPage && !isOld && (
          <div className={cx(styles['older'])}>
            <Button
              isPending={q.isFetchingNextPage}
              onPress={() => {
                void q.fetchNextPage();
              }}
            >
              {tbh(
                q.isFetchingNextPage ? 'older.loading' : q.isFetchNextPageError ? 'again' : 'older',
              )}
            </Button>
            <span role="status">{q.isFetchNextPageError ? tbh('older.failed') : ''}</span>
          </div>
        )}
        <InPersonal {...personal} />
      </section>
      <PageNote note={restore.note} onUndo={(r) => void restore.undo(r)} onEnd={restore.endNote} />
      {asked !== null && (
        <RestoreDialog
          tenant={tenant}
          uid={uid}
          {...asked}
          self={self}
          when={row}
          onClose={() => {
            restore.setAsked(null);
          }}
          onUnsure={() => void refetch()}
          onDone={(r, before) => {
            hasRestored.current = true;
            restore.done(r, asked.version.version, before);
          }}
        />
      )}
    </div>
  );
}

/** A run grows at its older end as more is read: its newest save stays. */
const keyOfRun = (saves: readonly BoardVersionInfo[]): string => `s${String(saves[0]?.version)}`;
