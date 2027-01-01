/**
 * "Saved queries" (SRF-083): one's own and those that everybody sees, of the page's language, with a search over their names and
 * how they begin. A press opens one; renaming and deleting are in the row.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import {
  currentOf,
  type SavedQuery,
  type SavedQueryArea,
  type SavedQueryLang,
  type SavedQueryList,
  type SavedQuerySummary,
} from '../../../api/savedQueries';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import type { Changes } from '../../../explore/saved/saving';
import { formatDate } from '../../../i18n/format';
import { tsq } from '../../../i18n/messages.savedQueries';
import { t } from '../../../i18n/t';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import { useTimeZone } from '../../../state/timeZone';
import { NotPrivate } from './NotPrivate';
import { refusalOf } from './refusal';
import styles from './saved.module.css';
import { useMaySave, useMayShare } from './useSavedQueries';

export interface SavedQueriesDialogProps {
  readonly lang: SavedQueryLang;
  readonly changes: Changes;
  /** Remembers where the page is, and says later whether it is there still. */
  readonly here: () => () => boolean;
  readonly onClose: () => void;
  readonly onOpen: (q: SavedQuery) => void;
  /** Renamed here, from the state `sent`. */
  readonly onRenamed: (q: SavedQuery, sent: string) => void;
  /** Somebody else has made this of it. */
  readonly onSeen: (q: SavedQuery) => void;
  readonly onDeleted: (uid: string) => void;
}

/** What is being done with a row. */
interface Act {
  readonly uid: string;
  readonly kind: 'open' | 'rename' | 'delete';
}
interface Told {
  readonly uid: string;
  readonly text: string;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });

/** "3 days ago", and the day itself when that is a week or more. */
function whenText(ms: number, now: number, zone: string): string {
  const by = Math.max(0, now - ms);
  if (by < 60_000) return tsq('justNow');
  if (by < HOUR) return ago.format(-Math.floor(by / 60_000), 'minute');
  if (by < DAY) return ago.format(-Math.floor(by / HOUR), 'hour');
  if (by < 7 * DAY) return ago.format(-Math.floor(by / DAY), 'day');
  return formatDate(ms, zone);
}

/** Whether all `words` are in its name or how it begins. */
const has = (q: SavedQuerySummary, words: readonly string[]): boolean => {
  const text = `${q.title}\n${q.text}`.toLowerCase();
  return words.every((w) => text.includes(w));
};

const summaryOf = (q: SavedQuery): SavedQuerySummary => {
  const { spec, ...rest } = q;
  return {
    ...rest,
    lang: spec.lang,
    text: spec.queries[0]?.text ?? '',
    queries: spec.queries.length,
  };
};

/** The name, in the row, until Enter or Escape. */
function RenameField(p: {
  readonly title: string;
  readonly busy: boolean;
  readonly onSave: (title: string) => void;
  /** `isKey`: by Escape, not because the focus went elsewhere. */
  readonly onLeave: (isKey: boolean) => void;
}): JSX.Element {
  const [title, setTitle] = useState(p.title);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The menu gives its focus back first.
    const later = setTimeout(() => {
      field.current?.focus();
      field.current?.select();
    }, 0);
    return () => {
      clearTimeout(later);
    };
  }, []);
  return (
    <input
      ref={field}
      className={cx(styles['rename'])}
      aria-label={tsq('save.name')}
      value={title}
      readOnly={p.busy}
      autoComplete="off"
      onChange={(e) => {
        setTitle(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || !['Enter', 'Escape'].includes(e.key)) return;
        e.preventDefault();
        // Escape leaves the field, not the dialog.
        e.stopPropagation();
        if (e.key === 'Enter') p.onSave(title);
        else p.onLeave(true);
      }}
      onBlur={(e) => {
        // To another window: it is still being typed.
        if (!p.busy && e.relatedTarget !== null) p.onLeave(false);
      }}
    />
  );
}

export function SavedQueriesDialog(p: SavedQueriesDialogProps): JSX.Element {
  const { lang } = p;
  const api = useApi();
  const queryClient = useQueryClient();
  const zone = useTimeZone();
  const maySave = useMaySave();
  const mayShare = useMayShare();
  const id = useId();
  const { text: live, announce } = usePoliteAnnouncer();
  const read = useQuery({
    queryKey: ['savedQueries', lang],
    // Each time it opens; what was there before shows until then.
    staleTime: 0,
    queryFn: async ({ signal }) => (await api.savedQueries()).list(lang, signal),
  });
  const [search, setSearch] = useState('');
  const [act, setAct] = useState<Act | null>(null);
  const [told, setTold] = useState<Told | null>(null);
  const [busy, setBusy] = useState(false);
  const isBusy = useRef(false);
  /** Until somebody closes it: then it is still drawn for a moment. */
  const isHere = useRef(false);
  useEffect(() => {
    isHere.current = true;
    return () => {
      isHere.current = false;
    };
  }, []);
  const [menu, setMenu] = useState<SavedQuerySummary | null>(null);
  const anchor = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** The row that Tab leads to. */
  const [at, setAt] = useState<string | null>(null);

  const items = read.data?.items;
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const wordsKey = words.join(' ');
  const areas = useMemo(() => {
    const wanted = wordsKey === '' ? [] : wordsKey.split(' ');
    const found = (items ?? []).filter((q) => has(q, wanted));
    return (['personal', 'shared'] as const)
      .map((area) => ({ area, rows: found.filter((q) => q.area === area) }))
      .filter(({ rows }) => rows.length > 0);
  }, [items, wordsKey]);
  const shown = areas.flatMap((a) => a.rows);
  const tab = shown.some((q) => q.uid === at) ? at : (shown[0]?.uid ?? null);

  const setRows = (make: (all: readonly SavedQuerySummary[]) => SavedQuerySummary[]): void => {
    // A read on its way has the list from before.
    void queryClient.cancelQueries({ queryKey: ['savedQueries', lang] });
    queryClient.setQueryData<SavedQueryList>(['savedQueries', lang], (l) =>
      l === undefined ? l : { ...l, items: make(l.items) },
    );
  };
  const putRow = (q: SavedQuery): void => {
    setRows((all) => all.map((x) => (x.uid === q.uid ? summaryOf(q) : x)));
  };
  const dropRow = (uid: string): void => {
    setRows((all) => all.filter((x) => x.uid !== uid));
  };
  /** ⋯ or the name of a row, when it has been drawn. */
  const focusRow = (uid: string, part: 'more' | 'main'): void => {
    setTimeout(() => {
      const row = listRef.current?.querySelector(`[data-saved-row="${uid}"]`);
      row?.querySelector<HTMLElement>(`[data-${part}]`)?.focus();
    }, 0);
  };

  /** One thing at a time; a refusal stands in the row, with what is there now. */
  const doing = async (a: Act, f: () => Promise<void>): Promise<void> => {
    if (isBusy.current) return;
    isBusy.current = true;
    setBusy(true);
    setTold(null);
    if (a.kind === 'open') setAct(a);
    try {
      await f();
    } catch (e) {
      let { text } = refusalOf(e, p.changes);
      const there = currentOf(e);
      if (there !== null) {
        putRow(there);
        p.onSeen(there);
        setAct(null);
        text = tsq('row.stale');
        focusRow(a.uid, 'more');
      } else if (isApiError(e, 'notFound')) {
        setAct(null);
        text = tsq('row.gone');
      } else if (a.kind === 'open') setAct(null);
      setTold({ uid: a.uid, text });
    }
    isBusy.current = false;
    setBusy(false);
  };
  const onOpen = (q: SavedQuerySummary): void => {
    const isThere = p.here();
    void doing({ uid: q.uid, kind: 'open' }, async () => {
      const now = await (await api.savedQueries()).get(q.uid);
      // Closed in the meantime, or the page has gone on: nobody wants it any more.
      if (isHere.current && isThere()) p.onOpen(now);
      else setAct(null);
    });
  };
  const onRename = (q: SavedQuerySummary, raw: string): void => {
    const title = raw.trim();
    if (title === q.title) {
      leave(q.uid);
      return;
    }
    void doing({ uid: q.uid, kind: 'rename' }, async () => {
      const { q: now, isSure } = await p.changes.change(await api.savedQueries(), q.uid, q.etag, {
        title,
      });
      putRow(now);
      // An answer before was lost: what else is new in it may be somebody else's, so it is only seen.
      if (isSure) p.onRenamed(now, q.etag);
      else p.onSeen(now);
      announce(tsq('said.renamed', { title }));
      setAct(null);
      focusRow(q.uid, 'more');
    });
  };
  const onDelete = (q: SavedQuerySummary): void => {
    void doing({ uid: q.uid, kind: 'delete' }, async () => {
      try {
        await (await api.savedQueries()).remove(q.uid, q.etag);
      } catch (e) {
        // Gone is what was wanted.
        if (!isApiError(e, 'notFound')) throw e;
      }
      dropRow(q.uid);
      p.onDeleted(q.uid);
      announce(tsq('said.deleted', { title: q.title }));
      setAct(null);
      searchRef.current?.focus();
    });
  };
  const leave = (uid: string, isKey = true): void => {
    setAct(null);
    setTold(null);
    if (isKey) focusRow(uid, 'more');
  };

  /** Up and down between the names, and from the first one back into the search. */
  const onListKey = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const names = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-main]') ?? [])];
    const here = names.findIndex((n) => n === document.activeElement);
    if (here < 0) return;
    e.preventDefault();
    if (here === 0 && e.key === 'ArrowUp') searchRef.current?.focus();
    else names[here + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  };

  const row = (q: SavedQuerySummary): JSX.Element => {
    const mine = act?.uid === q.uid ? act.kind : null;
    const who =
      q.area === 'shared' && q.updated_by.kind !== 'local' ? `${q.updated_by.name} · ` : '';
    return (
      <li key={q.uid} className={cx(styles['row'])} data-saved-row={q.uid}>
        <div className={cx(styles['rowTop'])}>
          {mine === 'rename' ? (
            <RenameField
              title={q.title}
              busy={busy}
              onSave={(title) => {
                onRename(q, title);
              }}
              onLeave={(isKey) => {
                leave(q.uid, isKey);
              }}
            />
          ) : (
            <button
              type="button"
              className={cx(styles['main'])}
              data-main=""
              tabIndex={q.uid === tab ? 0 : -1}
              aria-busy={mine === 'open'}
              onFocus={() => {
                setAt(q.uid);
              }}
              onClick={() => {
                onOpen(q);
              }}
            >
              <span className={cx(styles['name'])} data-name="">
                {q.title}
              </span>{' '}
              <span className={cx(styles['when'])}>
                {who}
                {whenText(Date.parse(q.updated_at), read.dataUpdatedAt, zone)}
              </span>{' '}
              <span className={cx(styles['text'])}>
                <code>{q.text}</code>
                {q.queries > 1 && <span> · {tsq('queries.many', { n: q.queries })}</span>}
              </span>
            </button>
          )}
          {maySave && (q.area === 'personal' || mayShare) && mine !== 'rename' && (
            <button
              type="button"
              className={cx(styles['more'])}
              data-more=""
              tabIndex={q.uid === tab ? 0 : -1}
              aria-label={tsq('more', { title: q.title })}
              aria-haspopup="menu"
              aria-expanded={menu?.uid === q.uid}
              onClick={(e) => {
                anchor.current = e.currentTarget;
                setMenu(q);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                // A key's click counts as one of a screen reader, after which the focus stays on the menu, not on its first item.
                e.preventDefault();
                anchor.current = e.currentTarget;
                setMenu(q);
              }}
            >
              <Icon name="ellipsis" />
            </button>
          )}
        </div>
        {mine === 'delete' && (
          <div className={cx(styles['ask'])} role="group" aria-label={tsq('delete.go')}>
            <p>{tsq(q.area === 'shared' ? 'delete.shared' : 'delete.ask')}</p>
            <Button
              isDisabled={busy}
              onPress={() => {
                onDelete(q);
              }}
            >
              {tsq('delete.go')}
            </Button>
            <Button
              autoFocus
              isDisabled={busy}
              onPress={() => {
                leave(q.uid);
              }}
            >
              {tsq('cancel')}
            </Button>
          </div>
        )}
        {told?.uid === q.uid && (
          <p role="alert" className={cx(styles['wrong'])}>
            {told.text}
          </p>
        )}
      </li>
    );
  };
  const section = (area: SavedQueryArea, rows: readonly SavedQuerySummary[]): JSX.Element => (
    <section key={area} aria-labelledby={id + area}>
      <h3 className={cx(styles['area'])}>
        <span id={id + area}>{tsq(area)}</span> <span>{rows.length}</span>
      </h3>
      {area === 'personal' && read.data?.private === false && <NotPrivate />}
      <ul className={cx(styles['rows'])}>{rows.map(row)}</ul>
    </section>
  );

  return (
    <ModalDialog
      title={tsq('list')}
      size="list"
      isOpen
      onCloseRequest={() => {
        if (isBusy.current && act?.kind !== 'open') return false;
        isHere.current = false;
        return true;
      }}
      onOpenChange={(isOpen) => {
        if (!isOpen) p.onClose();
      }}
    >
      <IconButton
        slot="close"
        icon="x"
        aria-label={t('lazy.close')}
        className={cx(styles['close'])}
      />
      <input
        ref={searchRef}
        type="search"
        className={cx(styles['search'])}
        aria-label={tsq('find')}
        placeholder={tsq('find')}
        value={search}
        // eslint-disable-next-line jsx-a11y/no-autofocus -- a dialog that is for finding
        autoFocus
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          listRef.current?.querySelector<HTMLElement>('[data-main]')?.focus();
        }}
      />
      {/* Not one of the rows' buttons: the arrows go on from the row that has the focus. */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div
        ref={listRef}
        className={cx(styles['list'])}
        data-long={(items?.length ?? 0) > 7 ? '' : undefined}
        data-scroll-fade=""
        onKeyDown={onListKey}
      >
        {items === undefined ? (
          read.isError ? (
            <div className={cx(styles['empty'])}>
              <p role="alert">{tsq('unread')}</p>
              <Button
                onPress={() => {
                  void read.refetch();
                }}
              >
                {tsq('again')}
              </Button>
            </div>
          ) : (
            <p role="status" className={cx(styles['empty'])}>
              {tsq('reading')}
            </p>
          )
        ) : items.length === 0 ? (
          <p className={cx(styles['empty'])}>{maySave && tsq('empty', { save: tsq('save') })}</p>
        ) : areas.length === 0 ? (
          <div className={cx(styles['empty'])}>
            <p role="status">{tsq('find.none')}</p>
            <Button
              onPress={() => {
                setSearch('');
                searchRef.current?.focus();
              }}
            >
              {tsq('find.clear')}
            </Button>
          </div>
        ) : (
          areas.map(({ area, rows }) => section(area, rows))
        )}
      </div>
      <p aria-live="polite" className={cx(styles['srOnly'])}>
        {live}
      </p>
      {menu !== null && (
        <Popover
          triggerRef={anchor}
          placement="bottom end"
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen) setMenu(null);
          }}
        >
          <Menu
            aria-label={tsq('more', { title: menu.title })}
            autoFocus="first"
            onClose={() => {
              setMenu(null);
            }}
            onAction={(kind) => {
              setTold(null);
              setAt(menu.uid);
              setAct({ uid: menu.uid, kind: kind === 'rename' ? 'rename' : 'delete' });
            }}
          >
            <MenuItem id="rename">{tsq('rename')}</MenuItem>
            <MenuItem id="delete">{tsq('delete')}</MenuItem>
          </Menu>
        </Popover>
      )}
    </ModalDialog>
  );
}
