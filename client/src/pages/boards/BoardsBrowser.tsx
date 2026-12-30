/**
 * The Boards page's contents (#877, IA-015, SRF-026, plan §4.7): a folder's folders and boards by name, in
 * the areas Shared and Personal (#879), and a search of both. Typing anywhere on the page goes to the
 * search; ↓ and ↑ go over the rows, Enter opens one, and from the search the first. Each row has the menu
 * it has in the tree.
 */
import { useQuery } from '@tanstack/react-query';
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Link, useHref, useNavigate } from 'react-router';
import { useCan } from '../../app/can';
import { useApi } from '../../app/providers';
import { preloadRoute } from '../../app/routeModules';
import { PERSONAL_FOLDER } from '../../api/types';
import { formatDate, formatTime } from '../../i18n/format';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { useFileDrop } from '../../kit/useFileDrop';
import { NotPrivate } from '../../shell/NotPrivate';
import { BOARD_LINK_STATE, useBoards, useBoardTree } from '../../shell/SidebarBoards';
import type { TreeAsk } from '../../shell/tree/asks';
import { preloadTreeDialogs } from '../../shell/tree/dialogs';
import { FilterField } from '../../shell/tree/FilterField';
import { fold, matchIn } from '../../shell/tree/filter';
import { focusLost } from '../../shell/tree/focusLost';
import { AreaGlyph, FolderGlyph } from '../../shell/tree/FolderGlyph';
import {
  areaOf,
  around,
  buildModel,
  EMPTY_MODEL,
  FOLDER_DEPTH_MAX,
  isPlaced,
  parentAt,
  placeText,
  type ParentNode,
  type TreeNode,
} from '../../shell/tree/model';
import { countText, tt } from '../../shell/tree/text';
import { TreeActions } from '../../shell/tree/TreeActions';
import type { MenuFor } from '../../shell/tree/TreeMenu';
import { contextSearchString } from '../../state/contextSearch';
import { cutQuery, folderSearch, useBoardsParams } from '../../state/useBoardsParams';
import { useTimeContext } from '../../state/useTimeContext';
import { isWindowKeyPathExcluded, windowKeyAction } from '../../state/useWindowKeys';
import pages from '../pages.module.css';
import { flatRows, rowsFound, rowsIn, type PageRow } from './boardRows';
import styles from './BoardsBrowser.module.css';
import { useSearchText } from './useSearchText';

/** A name with the part that was searched for. */
function Name({ title, query }: { title: string; query: string }) {
  const at = matchIn(title, query);
  if (at === null) return title;
  return (
    <>
      {title.slice(0, at[0])}
      <mark className={cx(styles['hit'])}>{title.slice(...at)}</mark>
      {title.slice(at[1])}
    </>
  );
}

interface RowProps {
  readonly row: PageRow;
  readonly index: number;
  /** Folded; '': no search, and no column for the folder. */
  readonly query: string;
  readonly tenant: string;
  /** The time Context of the links. */
  readonly search: ReturnType<typeof useTimeContext>['search'];
  readonly timeZone: string;
  readonly mayWrite: boolean;
  readonly onMenu: (node: TreeNode, more: Element) => void;
}

const Row = memo(function Row(p: RowProps) {
  const { row, query, tenant, search } = p;
  const { node } = row;
  const personal = areaOf(node).personal;
  const inFolder = (uid: string) => ({
    pathname: `/t/${tenant}/boards`,
    search: folderSearch(search, uid),
  });
  const preload = (): void => {
    if (row.kind === 'board') preloadRoute('board');
  };
  return (
    <tr data-row={p.index} data-key={node.key}>
      <td className={cx(styles['name'])}>
        <span className={cx(styles['cell'])}>
          {row.kind === 'folder' ? (
            <FolderGlyph
              empty={node.kind === 'folder' && node.items.length === 0}
              personal={personal}
            />
          ) : (
            <Icon name="layout-dashboard" className={cx(styles['board'])} />
          )}
          <Link
            to={
              row.kind === 'folder'
                ? inFolder(node.uid)
                : {
                    pathname: `/t/${tenant}/board/${node.uid}`,
                    search: contextSearchString(search),
                  }
            }
            state={row.kind === 'folder' ? undefined : BOARD_LINK_STATE}
            className={cx(pages['rowLink'], styles['link'])}
            title={node.title}
            onPointerEnter={preload}
            onFocus={preload}
          >
            <Name title={node.title} query={query} />
          </Link>
          {row.kind === 'folder' && row.boards !== null && row.boards > 0 && (
            <span className={cx(styles['aside'])}>{countText(row.boards, 0)}</span>
          )}
          {query === '' && !isPlaced(node) && (
            <span className={cx(styles['aside'])}>{tt('page.lost')}</span>
          )}
        </span>
      </td>
      {query !== '' && (
        <td className={cx(styles['place'])}>
          {isPlaced(node) ? (
            <Link
              to={inFolder(node.parent.uid)}
              className={cx(pages['rowLink'], styles['placeLink'])}
              title={placeText(node.parent)}
              aria-label={placeText(node.parent)}
            >
              <AreaGlyph personal={personal} />
              {/* A long one is cut in the middle: the area and the folder itself say most. */}
              {node.parent.kind === 'folder' && (
                <span className={cx(styles['lead'])}>{`${placeText(node.parent.parent)} / `}</span>
              )}
              <span className={cx(styles['last'])}>{node.parent.title}</span>
            </Link>
          ) : (
            '—'
          )}
        </td>
      )}
      <td className={cx(styles['date'])}>
        {row.kind === 'board' && row.ms !== null && (
          <>
            {formatDate(row.ms, p.timeZone)}
            <span className={cx(styles['time'])}>, {formatTime(row.ms, p.timeZone)}</span>
          </>
        )}
      </td>
      <td className={cx(styles['by'])}>{row.kind === 'board' && row.by}</td>
      <td className={cx(styles['actions'])}>
        {(p.mayWrite || row.kind === 'board') && (
          <More
            title={node.title}
            onPress={(more) => {
              p.onMenu(node, more);
            }}
          />
        )}
      </td>
    </tr>
  );
});

function More({ title, onPress }: { title: string; onPress: (more: Element) => void }) {
  return (
    <button
      type="button"
      className={cx(styles['more'])}
      aria-label={tt('actions', { title })}
      aria-haspopup="menu"
      onPointerEnter={preloadTreeDialogs}
      onFocus={preloadTreeDialogs}
      onClick={(e) => {
        onPress(e.currentTarget);
      }}
    >
      <Icon name="ellipsis" />
    </button>
  );
}

/** What isn't as it should be, and perhaps a way to try again. */
function Line({ text, retry }: { text: string; retry?: () => void }) {
  return (
    <p className={cx(styles['line'])} role={retry === undefined ? undefined : 'alert'}>
      {text}
      {retry !== undefined && (
        <Button variant="ghost" className={cx(styles['retry'])} onPress={retry}>
          {t('lazy.retry')}
        </Button>
      )}
    </p>
  );
}

/** "Shared / Infrastructure / Kafka": each a link but the last, which has its menu beside it. */
function FolderPath({
  at,
  to,
  children,
}: {
  at: ParentNode;
  to: (uid: string) => { pathname: string; search: string };
  children: ReactNode;
}) {
  return (
    <nav aria-label={tt('page.path')} className={cx(styles['path'])}>
      <ol>
        {around(at).map((n) => (
          <li key={n.key}>
            {n.kind === 'area' && <AreaGlyph personal={n.personal} />}
            <Link to={to(n.uid)} className={cx(styles['step'])} title={n.title}>
              {n.title}
            </Link>
            <span className={cx(styles['slash'])} aria-hidden="true">
              /
            </span>
          </li>
        ))}
        <li className={cx(styles['here'])} aria-current="location">
          <FolderGlyph open personal={areaOf(at).personal} />
          <span className={cx(styles['hereName'])} title={at.title}>
            {at.title}
          </span>
          {children}
        </li>
      </ol>
    </nav>
  );
}

export function BoardsBrowser({ tenant }: { readonly tenant: string }) {
  const { search, timeZone } = useTimeContext();
  const { params, set } = useBoardsParams();
  const api = useApi();
  const navigate = useNavigate();
  const mayWrite = useCan('board.write');
  const list = useBoards(tenant);
  const tree = useBoardTree(tenant);
  const [text, type] = useSearchText(params.q, set);
  // Typing doesn't wait for the rows.
  const sought = useDeferredValue(text);
  const query = fold(sought.trim());

  const model = useMemo(
    () => (tree.data === undefined ? EMPTY_MODEL : buildModel(tree.data, mayWrite)),
    [tree.data, mayWrite],
  );
  const cut = tree.data?.truncated === true;
  const noTree = tree.data === undefined && tree.isError;
  const noList = list.data === undefined && list.isError;
  // Nothing to look for in the folders: the search has all this page can tell only from a whole list.
  const partial =
    noList || (list.data !== undefined && (list.data.truncated || list.data.tagsStale > 0));
  const asks = partial && params.q !== '';
  const found = useQuery({
    queryKey: ['boards', tenant, 'search', params.q],
    queryFn: ({ signal }) => api.listBoards(tenant, signal, { q: params.q }),
    enabled: asks,
  });
  /** The server's answer is still to come, for what is typed. */
  const waits =
    query !== '' && partial && (cutQuery(sought) !== params.q || (asks && found.isFetching));

  const there = parentAt(model, params.folder);
  /** A folder that isn't there; not known while the tree is read again. */
  const gone = there === undefined && tree.data !== undefined && !tree.isFetching;
  const at: ParentNode = there ?? model.areas[0];
  const fresh = cutQuery(sought) === params.q ? found.data : undefined;
  const { rows, more } = useMemo(() => {
    if (query !== '') return rowsFound(model, sought, list.data, fresh, cut);
    if (noTree) return { rows: list.data ? flatRows(model, list.data) : [], more: false };
    return { rows: rowsIn(model, at, list.data, cut), more: false };
  }, [query, sought, model, list.data, fresh, cut, noTree, at]);

  const [ask, setAsk] = useState<TreeAsk | null>(null);
  const [menu, setMenu] = useState<MenuFor | null>(null);
  /** The row whose menu was opened last. */
  const from = useRef(0);
  const openMenu = useCallback((node: TreeNode, el: Element): void => {
    preloadTreeDialogs();
    from.current = Number(el.closest<HTMLElement>('[data-row]')?.dataset['row'] ?? 0);
    setMenu({ node, li: el.closest('tr, li') ?? el, more: el, at: null });
  }, []);
  const base = useHref({ pathname: `/t/${tenant}/board/`, search: '' });
  const inFolder = (uid: string) => ({
    pathname: `/t/${tenant}/boards`,
    search: folderSearch(search, uid),
  });

  // Dashboard files that are dropped are offered for import (#888), unless a dialog is open.
  useFileDrop((files) => {
    if (mayWrite && document.querySelector('[role="dialog"]') === null)
      setAsk({ kind: 'import', parent: at, files });
  });

  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const links = (): HTMLElement[] => [
    ...(root.current?.querySelectorAll<HTMLElement>('[data-row] > :first-child a') ?? []),
  ];
  /** Typing anywhere on the page goes to the search. */
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key.length !== 1 || e.key === ' ' || e.defaultPrevented || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || e.altKey || windowKeyAction(e) !== null) return;
      if (isWindowKeyPathExcluded(e.composedPath())) return;
      if (document.querySelector('[role$="dialog"], [role="menu"]') !== null) return;
      const input = field.current;
      if (input === null) return;
      if (e.key === '/') e.preventDefault();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  /** The row that has the focus: when it goes, the focus stays about where it was. */
  const held = useRef<{ readonly folder: string; readonly row: number } | null>(null);
  /** The folder just made here, which takes the focus once it has a row. */
  const made = useRef<string | null>(null);
  const focusNear = (row: number): void => {
    const all = links();
    (all[Math.min(row, all.length - 1)] ?? field.current)?.focus();
  };
  useLayoutEffect(() => {
    if (made.current !== null) {
      const link = root.current?.querySelector<HTMLElement>(
        `[data-key="${CSS.escape(made.current)}"] a`,
      );
      if (link) {
        made.current = null;
        link.focus();
      }
    }
    if (held.current === null || !focusLost()) return;
    focusNear(held.current.folder === at.key ? held.current.row : 0);
  });
  const onFocus = (e: FocusEvent): void => {
    // A dialog's or a menu's comes here too, by way of React.
    if (!e.currentTarget.contains(e.target)) return;
    const row = e.target.closest<HTMLElement>('[data-row]')?.dataset['row'];
    held.current = { folder: at.key, row: Number(row ?? 0) };
  };
  const onBlur = (e: FocusEvent): void => {
    // An element that is taken out of the page sends none.
    if (document.activeElement !== e.target) held.current = null;
  };
  const onRowKeys = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const row = (e.target as Element).closest<HTMLElement>('[data-row]');
    if (row === null) return;
    const all = links();
    const i = Number(row.dataset['row']);
    if (e.key === 'ArrowDown') all[i + 1]?.focus();
    else if (e.key === 'ArrowUp') (all[i - 1] ?? field.current)?.focus();
    else if (e.key === 'Home') all[0]?.focus();
    else if (e.key === 'End') all.at(-1)?.focus();
    else return;
    e.preventDefault();
  };
  const openFirst = (): void => {
    // Of what is typed now, which the rows may still be behind of.
    const [first] =
      fold(text.trim()) === query ? rows : rowsFound(model, text, list.data, undefined, cut).rows;
    if (text.trim() === '' || first === undefined) return;
    if (first.kind === 'folder') void navigate(inFolder(first.node.uid));
    else
      void navigate(
        { pathname: `/t/${tenant}/board/${first.node.uid}`, search: contextSearchString(search) },
        { state: BOARD_LINK_STATE },
      );
  };

  const adder = (kind: 'newFolder' | 'import' | 'newBoard') => ({
    onHoverStart: preloadTreeDialogs,
    onFocus: preloadTreeDialogs,
    onPress: () => {
      setAsk({ kind, parent: at });
    },
  });
  const readAll = (): void => {
    if (noTree) void tree.refetch();
    if (noList) void list.refetch();
  };

  let body;
  if (tree.data === undefined && (!noTree || (!noList && list.data === undefined)))
    body = (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('boards.loading')}
      </p>
    );
  else if (noTree && noList) body = <Line text={t('boards.error')} retry={readAll} />;
  else if (rows.length === 0 && query !== '')
    body = waits ? (
      <p className={cx(pages['muted'])} aria-busy="true">
        {tt('page.searching')}
      </p>
    ) : (
      <EmptyState title={tt('page.nothing', { q: sought.trim() })}>
        <p className={cx(pages['muted'])}>{tt('page.nothingHint')}</p>
      </EmptyState>
    );
  else if (rows.length === 0)
    body = (
      <EmptyState
        title={
          at.kind === 'folder'
            ? tt('page.emptyFolder')
            : at.personal
              ? tt('noPersonal')
              : t('boards.empty')
        }
      >
        {mayWrite && at.kind === 'folder' && (
          <p className={cx(pages['muted'])}>{tt('page.emptyHint')}</p>
        )}
        {at.kind === 'area' && !at.personal && (
          <p className={cx(pages['muted'])}>{t('boards.emptyDetail')}</p>
        )}
      </EmptyState>
    );
  else
    body = (
      <table
        className={cx(styles['table'])}
        aria-label={
          query !== ''
            ? tt('page.found')
            : noTree
              ? t('boards.list')
              : tt('page.in', { title: at.title })
        }
        data-found={query === '' ? undefined : ''}
      >
        <thead>
          <tr>
            <th scope="col" className={cx(styles['name'])}>
              {t('boards.col.name')}
            </th>
            {query !== '' && (
              <th scope="col" className={cx(styles['place'])}>
                {tt('folder')}
              </th>
            )}
            <th scope="col" className={cx(styles['date'])}>
              {t('boards.col.updated')}
            </th>
            <th scope="col" className={cx(styles['by'])}>
              {t('boards.col.updatedBy')}
            </th>
            <th scope="col" className={cx(styles['actions'])}>
              <span className={cx(styles['hidden'])}>{t('boards.col.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <Row
              key={row.node.key}
              row={row}
              index={i}
              query={query}
              tenant={tenant}
              search={search}
              timeZone={timeZone}
              mayWrite={mayWrite}
              onMenu={openMenu}
            />
          ))}
        </tbody>
      </table>
    );

  const area = areaOf(at);
  return (
    <div
      ref={root}
      role="presentation"
      className={cx(pages['page'], styles['browser'])}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onRowKeys}
    >
      <div className={cx(styles['bar'])}>
        <div className={cx(styles['find'])}>
          <FilterField
            ref={field}
            label={tt('page.search')}
            hint={tt('page.hint')}
            text={text}
            count={query === '' || waits ? null : rows.length}
            onText={type}
            onClear={() => {
              type('');
              field.current?.focus();
            }}
            onDown={() => {
              focusNear(0);
            }}
            onEnter={openFirst}
          />
        </div>
        {model.shown.length > 1 && !noTree && (
          <SegmentedControl
            label={tt('page.area')}
            value={query === '' ? area.uid : null}
            options={model.shown.map((a) => ({
              id: a.uid,
              label: a.title,
              glyph: <AreaGlyph personal={a.personal} />,
            }))}
            onChange={(uid) => {
              set({ folder: uid, q: '' });
            }}
            onReselect={(uid) => {
              if (at.uid !== uid) set({ folder: uid, q: '' });
            }}
          />
        )}
        {mayWrite && (
          <div className={cx(styles['adders'])}>
            <Button {...adder('newFolder')} isDisabled={at.level >= FOLDER_DEPTH_MAX || noTree}>
              <FolderGlyph personal={area.personal} />
              {tt('newFolder')}
            </Button>
            <Button {...adder('import')}>
              <Icon name="import" />
              {t('boards.import')}
            </Button>
            <Button variant="primary" {...adder('newBoard')}>
              <Icon name="plus" />
              {t('boards.new')}
            </Button>
          </div>
        )}
      </div>
      {query !== '' && !noTree && model.shown.length > 1 && (
        <p className={cx(styles['line'])}>{tt('page.everywhere')}</p>
      )}
      {query === '' && at.kind === 'folder' && (
        <FolderPath at={at} to={inFolder}>
          {mayWrite && (
            <More
              title={at.title}
              onPress={(el) => {
                openMenu(at, el);
              }}
            />
          )}
        </FolderPath>
      )}
      {query === '' && gone && <Line text={tt('page.deleted')} />}
      {query === '' && area.uid === PERSONAL_FOLDER && !model.private && <NotPrivate />}
      {noTree && !noList && list.data !== undefined && (
        <Line text={tt('page.noTree')} retry={readAll} />
      )}
      {noList && !noTree && query === '' && <Line text={tt('page.noList')} retry={readAll} />}
      {query !== '' && asks && found.isError && (
        <Line
          text={tt('page.noSearch')}
          retry={() => {
            void found.refetch();
          }}
        />
      )}
      {body}
      {query === '' && cut && <Line text={tt('page.cut')} />}
      {query === '' && noTree && list.data?.truncated === true && (
        <Line text={t('boards.truncated')} />
      )}
      {query !== '' && more && <Line text={tt('page.matches')} />}
      <TreeActions
        tenant={tenant}
        model={model}
        whole={tree.data !== undefined && !cut}
        ask={ask}
        onAsk={setAsk}
        menu={{
          of: menu,
          close: () => {
            setMenu(null);
          },
          href: (uid) => `${base}${uid}${contextSearchString(search)}`,
        }}
        onDone={(done, folder) => {
          if (folder !== undefined && query === '' && folder.parent === at.uid)
            made.current = `f:${folder.uid}`;
          // The folder on the page is gone: what was in it is in the one around it.
          if (done.kind === 'deleteFolder' && done.node.key === at.key)
            set({ folder: done.node.parent.uid }, { replace: true });
        }}
        onLost={() => {
          focusNear(from.current);
        }}
      />
    </div>
  );
}
