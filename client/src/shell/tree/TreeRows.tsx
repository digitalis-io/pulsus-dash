/**
 * The rows of the board tree (#877, plan §4.5): the ARIA tree pattern, nested, with the areas Shared and
 * Personal as its first level (#879). Each item takes the focus; a board's holds a real link. Each row reads its own state from the
 * `TreeView`, so opening a folder or moving the focus renders no other row. The tree handles every
 * event (`BoardTree.tsx`).
 */
import { createContext, memo, useCallback, useContext, useSyncExternalStore } from 'react';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { AreaGlyph, FolderGlyph } from './FolderGlyph';
import { matchIn } from './filter';
import {
  visibleNodes,
  type AreaNode,
  type BoardNode,
  type FolderNode,
  type RowNode,
} from './model';
import type { TreeView } from './openState';
import { tt } from './text';
import { useUnfold } from './useUnfold';
import styles from './BoardTree.module.css';

export interface TreeRowsContext {
  readonly view: TreeView;
  /** A board's address, with the time Context. */
  readonly href: (uid: string) => string;
  /** What to know about Personal before trusting it (#879); null once it is private. */
  readonly notice: string | null;
  /** Else boards and folders are to look at only, by the user's role (#60). */
  readonly mayWrite: boolean;
  /** What the filter looks for, folded; '': no filter. */
  readonly query: string;
}

export const TreeContext = createContext<TreeRowsContext | null>(null);

function useTree(): TreeRowsContext {
  const tree = useContext(TreeContext);
  if (tree === null) throw new Error('a tree row outside its tree');
  return tree;
}

/** Folders with more rows than this open and close at once. */
const MOVING_ROWS_MAX = 40;

/** The element of a row. */
export const rowId = (key: string): string => `board-tree-${key}`;

/** A name with the part that the filter found. */
function Name({ id, title }: { id: string; title: string }) {
  const { query } = useTree();
  const at = matchIn(title, query);
  return (
    <span id={`${id}-name`} className={cx(styles['name'])} data-menu-name="">
      {at === null ? (
        title
      ) : (
        <>
          {title.slice(0, at[0])}
          <mark className={cx(styles['hit'])}>{title.slice(...at)}</mark>
          {title.slice(at[1])}
        </>
      )}
    </span>
  );
}

function Rows({ items, way }: { items: readonly RowNode[]; way: string | null }) {
  const at = items.findIndex((n) => n.key === way);
  return items.map((node, i) => (
    <Row
      key={node.key}
      node={node}
      at={i + 1}
      of={items.length}
      lit={i < at ? 'past' : i === at ? 'to' : undefined}
    />
  ));
}

interface RowProps {
  readonly node: RowNode;
  readonly at: number;
  readonly of: number;
  /** The guide beside the row leads to the marked board: past the row, or to it. */
  readonly lit: 'past' | 'to' | undefined;
}

const Row = memo(function Row({ node, at, of, lit }: RowProps) {
  const { view, notice } = useTree();
  const subscribe = useCallback(
    (changed: () => void) => view.subscribeRow(node.key, changed),
    [view, node.key],
  );
  useSyncExternalStore(subscribe, () => view.rowState(node.key));
  const stop = view.active === node.key;
  const marked = view.marked === node.key;
  const open = node.kind !== 'board' && view.isOpen(node.uid);
  const id = rowId(node.key);
  return (
    <div
      id={id}
      role="treeitem"
      tabIndex={stop ? 0 : -1}
      aria-level={node.level + 1}
      aria-setsize={of}
      aria-posinset={at}
      aria-expanded={node.kind === 'board' ? undefined : open}
      aria-current={marked ? 'page' : undefined}
      aria-selected={marked ? true : undefined}
      aria-labelledby={`${id}-name`}
      aria-description={node.kind === 'area' && node.personal ? (notice ?? undefined) : undefined}
      className={cx(styles['item'])}
      data-depth={node.level}
      data-tree-key={node.key}
      data-lit={lit}
      data-soft={view.soft === node.key ? '' : undefined}
      data-area={node.kind === 'area' ? node.uid : undefined}
      data-dragged={view.has('drag', node.key) || view.has('wait', node.key) ? '' : undefined}
      data-bar={view.has('bar', node.key) ? '' : undefined}
      data-drop={view.has('drop', node.key) ? '' : undefined}
    >
      {node.kind === 'area' ? (
        <AreaRow node={node} id={id} open={open} />
      ) : node.kind === 'folder' ? (
        <FolderRow node={node} id={id} open={open} />
      ) : (
        <BoardRow node={node} id={id} />
      )}
    </div>
  );
});

/** `look`: its menu has something for who can't change it. */
function More({ title, look = false }: { title: string; look?: boolean }) {
  const { mayWrite } = useTree();
  if (!mayWrite && !look) return null;
  return (
    <button
      type="button"
      tabIndex={-1}
      className={cx(styles['more'])}
      aria-label={tt('actions', { title })}
      aria-haspopup="menu"
      data-tree-more=""
    >
      <Icon name="ellipsis" />
    </button>
  );
}

/** Quieter than the folders under it: a heading that opens and closes, which stays in view. */
function AreaRow({ node, id, open }: { node: AreaNode; id: string; open: boolean }) {
  const { view, notice, mayWrite, query } = useTree();
  const moving = view.animate && visibleNodes(node.items, view.isOpen).length <= MOVING_ROWS_MAX;
  const { inPage, phase } = useUnfold(open, moving);
  return (
    <>
      <div className={cx(styles['row'], styles['areaRow'])} data-tree-row="">
        <span className={cx(styles['face'])}>
          <AreaGlyph personal={node.personal} />
          <span id={`${id}-name`} className={cx(styles['name'])}>
            {node.title}
          </span>
        </span>
        {node.personal && notice !== null && (
          <button
            type="button"
            tabIndex={-1}
            className={cx(styles['about'])}
            aria-label={tt('aboutPersonal')}
            data-tree-about=""
          >
            <Icon name="info" />
          </button>
        )}
        <More title={node.title} />
        <Icon name="chevron-down" className={cx(styles['areaChevron'])} />
      </div>
      {inPage && (
        <div className={cx(styles['unfold'])} data-phase={phase}>
          {node.items.length === 0 ? (
            <div role="group" className={cx(styles['none'])}>
              {tt(query !== '' ? 'filter.none' : node.personal ? 'noPersonal' : 'none')}
              {/* The keyboard has it in the row's menu: the tree is one tab stop. */}
              {mayWrite && query === '' && (
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx(styles['quiet'])}
                  data-tree-new=""
                >
                  {tt('newBoard')}
                </button>
              )}
            </div>
          ) : (
            <div role="group" className={cx(styles['areaGroup'])}>
              <Rows items={node.items} way={null} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

function BoardRow({ node, id }: { node: BoardNode; id: string }) {
  const { href, mayWrite } = useTree();
  return (
    <div className={cx(styles['row'])} data-tree-row="" draggable={mayWrite ? true : undefined}>
      <a href={href(node.uid)} tabIndex={-1} draggable={false} className={cx(styles['face'])}>
        <Icon name="layout-dashboard" className={cx(styles['board'])} />
        <Name id={id} title={node.title} />
      </a>
      <More title={node.title} look />
    </div>
  );
}

function FolderRow({ node, id, open }: { node: FolderNode; id: string; open: boolean }) {
  const { view, mayWrite } = useTree();
  const rows = visibleNodes(node.items, view.isOpen).length;
  const moving = view.animate && rows <= MOVING_ROWS_MAX;
  const { inPage, phase } = useUnfold(open, moving);
  return (
    <>
      <div className={cx(styles['row'])} data-tree-row="" draggable={mayWrite ? true : undefined}>
        <span className={cx(styles['face'])}>
          <Icon name="chevron-right" className={cx(styles['chevron'])} />
          <FolderGlyph open={open || view.has('drop', node.key)} empty={node.items.length === 0} />
          <Name id={id} title={node.title} />
        </span>
        <More title={node.title} />
      </div>
      {inPage && (
        <div className={cx(styles['unfold'])} data-phase={phase}>
          {node.items.length === 0 ? (
            <div role="group" className={cx(styles['empty'])}>
              {tt('empty')}
            </div>
          ) : (
            <div
              role="group"
              ref={(el) => {
                el?.style.setProperty('--rows', String(rows));
              }}
              className={cx(styles['group'], styles['rows'])}
            >
              <Rows items={node.items} way={view.wayFrom(node.key)} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

export { Rows as TreeRows };
