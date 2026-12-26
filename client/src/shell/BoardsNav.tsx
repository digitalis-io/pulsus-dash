/**
 * Boards in the left menu (#877, IA-021): the link to the Boards page, and under it the boards as a tree
 * (`tree/BoardTree.tsx`). The tree and its data load once the browser is idle after the first load, or
 * as the pointer or the focus comes near, so a board's own queries go first. Until they are in, the
 * menu keeps the space the tree had last time.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { safeStorage } from '../theme/theme';
import { readTreeMemory, writeTreeMemory } from './boardsNavState';
import { useBoardTree } from './SidebarBoards';
import type { TreeAsk } from './tree/asks';
import type { BoardTreeProps } from './tree/BoardTree';
import { useShellRoute } from './useShellRoute';
import styles from './Sidebar.module.css';

export const boardTreeLoader = chunkLoader(() => import('./tree/BoardTree'));

/** The tree once its chunk and data are in; until then its space, or a failure with Retry. */
function Tree(p: Omit<BoardTreeProps, 'tree'>) {
  const chunk = useChunk(boardTreeLoader);
  const query = useBoardTree(p.tenant);
  if (chunk.kind === 'ready' && query.data !== undefined) {
    const { BoardTree } = chunk.value;
    return <BoardTree {...p} tree={query.data} />;
  }
  if (!p.shown) return null;
  const noData = query.isError && query.data === undefined;
  if (chunk.kind !== 'failed' && !noData) return <Space />;
  const busy = (chunk.kind === 'failed' && chunk.busy) || (noData && query.isFetching);
  return (
    <div className={cx(styles['failed'])} role="alert" aria-busy={busy}>
      {t('boards.error')}
      <Button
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

export function BoardsNav({
  rail,
  onMarked,
  children,
}: {
  /** The collapsed menu: the link only. */
  rail: boolean;
  onMarked: (marked: boolean) => void;
  /** The link to the Boards page. */
  children: ReactNode;
}) {
  const { tenant } = useShellRoute();
  const part = useSyncExternalStore(boardTreeLoader.subscribe, boardTreeLoader.loaded);
  const [open, setOpen] = useState(() => readTreeMemory(safeStorage()).open);
  const [pressed, setPressed] = useState(false);
  const [near, setNear] = useState(part !== null);
  const [ask, setAsk] = useState<TreeAsk | null>(null);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (near || rail) return undefined;
    const go = (): void => {
      setNear(true);
    };
    const el = row.current;
    el?.addEventListener('pointerenter', go);
    el?.addEventListener('focusin', go);
    // Safari has no idle callback: its timer runs after the first paint.
    const idle = typeof requestIdleCallback === 'function';
    const id = idle ? requestIdleCallback(go, { timeout: 2000 }) : window.setTimeout(go);
    return () => {
      el?.removeEventListener('pointerenter', go);
      el?.removeEventListener('focusin', go);
      if (idle) cancelIdleCallback(id);
      else window.clearTimeout(id);
    };
  }, [near, rail]);
  if (rail) return <li>{children}</li>;
  return (
    <li ref={row} className={cx(styles['boards'])}>
      {children}
      <span className={cx(styles['tools'])}>
        {part !== null && <part.AddButton className={cx(styles['tool'])} onAsk={setAsk} />}
        <Button
          variant="ghost"
          className={cx(styles['tool'])}
          aria-label={t('nav.boardList')}
          aria-expanded={open}
          onPress={() => {
            writeTreeMemory(safeStorage(), { open: !open });
            setPressed(true);
            setOpen(!open);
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
