/**
 * Boards in the left menu (#877, IA-021): the link to the Boards page, and under it the boards as a tree
 * (`tree/BoardTree.tsx`). The tree and its data load once the browser is idle, on a board's page after
 * its panels have asked for their data (`afterBoard.ts`), or as the pointer or the focus comes near.
 * Until they are in, the menu keeps the space the tree had last time.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Dialog, DialogTrigger } from 'react-aria-components';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import { t } from '../i18n/start';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { Popover } from '../kit/Popover';
import { Tooltip } from '../kit/Tooltip';
import { safeStorage } from '../theme/theme';
import { readTreeMemory, writeTreeMemory } from './boardsNavState';
import { BoardsHeight, useBoardsHeight } from './BoardsHeight';
import { useBoardTree } from './SidebarBoards';
import type { TreeAsk } from './tree/asks';
import type { BoardTreeProps } from './tree/BoardTree';
import { useQuiet } from './useQuiet';
import { useShellRoute } from './useShellRoute';
import { useVisit } from './useVisit';
import styles from './Sidebar.module.css';

export const boardTreeLoader = chunkLoader(() => import('./tree/BoardTree'));

/** The tree once its chunk and data are in; until then its space, or a failure with Retry. */
function Tree({ edge, ...p }: Omit<BoardTreeProps, 'tree'> & { readonly edge?: ReactNode }) {
  const chunk = useChunk(boardTreeLoader);
  const query = useBoardTree(p.tenant);
  if (chunk.kind === 'ready' && query.data !== undefined) {
    const { BoardTree } = chunk.value;
    return (
      <>
        <BoardTree {...p} tree={query.data} />
        {p.shown && edge}
      </>
    );
  }
  if (!p.shown) return null;
  const noData = query.isError && query.data === undefined;
  if (chunk.kind !== 'failed' && !noData) return <Space />;
  const busy = (chunk.kind === 'failed' && chunk.busy) || (noData && query.isFetching);
  return (
    <div className={cx(styles['failed'])} role="alert" aria-busy={busy}>
      {t('nav.boardsFailed')}
      <Button
        variant="ghost"
        className={cx(styles['retry'])}
        onPress={() => {
          if (busy) return;
          if (chunk.kind === 'failed') chunk.retry();
          if (noData) void query.refetch();
        }}
      >
        {t('lazy.retry')}
      </Button>
    </div>
  );
}

function Space() {
  const rows = useCallback((el: HTMLDivElement | null): void => {
    el?.style.setProperty('--rows', String(readTreeMemory(safeStorage()).rows ?? 0));
  }, []);
  return <div ref={rows} className={cx(styles['space'])} aria-busy="true" />;
}

const nothing = (): void => undefined;

/**
 * Boards in the collapsed menu (#877 part 4): its icon opens the tree beside the rail, with the filter ready to
 * type in and a link to the Boards page. Choosing a page closes it; Escape goes back to the icon.
 */
function RailBoards({
  marked,
  onMarked,
}: {
  marked: boolean;
  onMarked: (marked: boolean) => void;
}) {
  const { tenant, routeId } = useShellRoute();
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState<TreeAsk | null>(null);
  const body = useRef<HTMLDivElement>(null);
  useVisit(() => {
    setOpen(false);
  });
  const load = (): void => {
    boardTreeLoader.load().catch(nothing);
  };
  const here =
    !marked && ['boards', 'board', 'boardHistory', 'deletedBoards'].includes(routeId ?? '');
  return (
    <li>
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Tooltip label={t('nav.boards')}>
          <Button
            variant="ghost"
            className={cx(styles['link'], styles['railButton'])}
            aria-label={t('nav.boards')}
            {...(here && { 'aria-current': 'page' as const })}
            onHoverStart={load}
            onFocus={load}
          >
            <Icon name="layout-dashboard" />
          </Button>
        </Tooltip>
        <Popover placement="right top" className={cx(styles['beside'])}>
          <Dialog
            aria-label={t('nav.boards')}
            className={cx(styles['flyout'])}
            onClick={(e) => {
              // As in the phone's menu: a link that the router follows, also to the page that is open.
              if (e.defaultPrevented && (e.target as Element).closest('a') !== null) setOpen(false);
            }}
          >
            <div ref={body} data-boards="">
              <Tree
                flyout
                tenant={tenant}
                shown
                animate
                ask={ask}
                onAsk={setAsk}
                onMarked={onMarked}
                onShow={nothing}
                focusBoards={() => {
                  body.current?.querySelector('input')?.focus();
                }}
              />
            </div>
          </Dialog>
        </Popover>
      </DialogTrigger>
    </li>
  );
}

export function BoardsNav({
  rail,
  sheet,
  marked,
  onMarked,
  children,
}: {
  /** The collapsed menu: a button that opens the tree beside it. */
  rail: boolean;
  /** The phone's menu: the boards have their usual height there, and no edge. */
  sheet: boolean;
  /** The current page is a row of the tree. */
  marked: boolean;
  onMarked: (marked: boolean) => void;
  /** The link to the Boards page. */
  children: ReactNode;
}) {
  const { tenant, routeId, uid } = useShellRoute();
  const part = useSyncExternalStore(boardTreeLoader.subscribe, boardTreeLoader.loaded);
  const [open, setOpen] = useState(() => readTreeMemory(safeStorage()).open);
  const [pressed, setPressed] = useState(false);
  const [near, setNear] = useState(part !== null);
  const [ask, setAsk] = useState<TreeAsk | null>(null);
  const row = useRef<HTMLLIElement>(null);
  const [height, setHeight] = useBoardsHeight(row, rail || sheet);
  const go = useCallback((): void => {
    setNear(true);
  }, []);
  useQuiet(!near && !rail, tenant, routeId === 'board' ? (uid ?? null) : null, go);
  useEffect(() => {
    if (near || rail) return undefined;
    const el = row.current;
    el?.addEventListener('pointerenter', go);
    el?.addEventListener('focusin', go);
    return () => {
      el?.removeEventListener('pointerenter', go);
      el?.removeEventListener('focusin', go);
    };
  }, [near, rail, go]);
  const show = (next: boolean): void => {
    writeTreeMemory(safeStorage(), { open: next });
    setPressed(true);
    setOpen(next);
  };
  if (rail) return <RailBoards marked={marked} onMarked={onMarked} />;
  return (
    <li ref={row} className={cx(styles['boards'])} data-boards="">
      {children}
      <span className={cx(styles['tools'])}>
        {part !== null && (
          <part.TreeTools tenant={tenant} className={cx(styles['tool'])} onAsk={setAsk} />
        )}
        <Button
          variant="ghost"
          className={cx(styles['tool'])}
          aria-label={t('nav.boardList')}
          aria-expanded={open}
          onPress={() => {
            show(!open);
          }}
        >
          <Icon name="chevron-down" />
        </Button>
      </span>
      {near ? (
        <Tree
          tenant={tenant}
          shown={open}
          animate={pressed}
          ask={ask}
          onAsk={setAsk}
          onMarked={onMarked}
          onShow={() => {
            show(true);
          }}
          edge={sheet ? undefined : <BoardsHeight own={height} onOwn={setHeight} />}
          focusBoards={() => {
            row.current?.querySelector('a')?.focus();
          }}
        />
      ) : (
        open && <Space />
      )}
    </li>
  );
}
