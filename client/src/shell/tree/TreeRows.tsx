/**
 * The rows of the board tree (#877, plan §4.5): the ARIA tree pattern, nested. Each item
 * takes the focus; a board's holds a real link. Each row reads its own state from the
 * `TreeView`, so opening a folder or moving the focus renders no other row. The tree handles every
 * event (`BoardTree.tsx`).
 */
import { createContext, memo, useContext, useSyncExternalStore } from 'react';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { FolderGlyph } from './FolderGlyph';
import { visibleNodes, type BoardNode, type FolderNode, type TreeNode } from './model';
import type { TreeView } from './openState';
import { tt } from './text';
import { useUnfold } from './useUnfold';
import styles from './BoardTree.module.css';

export interface TreeRowsContext {
  readonly view: TreeView;
  /** A board's address, with the time Context. */
  readonly href: (uid: string) => string;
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

function Rows({ items, way }: { items: readonly TreeNode[]; way: string | null }) {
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
  readonly node: TreeNode;
  readonly at: number;
  readonly of: number;
  /** The guide beside the row leads to the marked board: past the row, or to it. */
  readonly lit: 'past' | 'to' | undefined;
}

const Row = memo(function Row({ node, at, of, lit }: RowProps) {
  const { view } = useTree();
  const stop = useSyncExternalStore(view.subscribe, () => view.active === node.key);
  const marked = useSyncExternalStore(view.subscribe, () => view.marked === node.key);
  const soft = useSyncExternalStore(view.subscribe, () => view.soft === node.key);
  const open = useSyncExternalStore(
    view.subscribe,
    () => node.kind === 'folder' && view.isOpen(node.uid),
  );
  const id = rowId(node.key);
  return (
    <div
      id={id}
      role="treeitem"
      tabIndex={stop ? 0 : -1}
      aria-level={node.level}
      aria-setsize={of}
      aria-posinset={at}
      aria-expanded={node.kind === 'folder' ? open : undefined}
      aria-current={marked ? 'page' : undefined}
      aria-selected={marked ? true : undefined}
      aria-labelledby={`${id}-name`}
      className={cx(styles['item'])}
      data-depth={node.level}
      data-tree-key={node.key}
      data-lit={lit}
      data-soft={soft ? '' : undefined}
    >
      {node.kind === 'folder' ? (
        <FolderRow node={node} id={id} open={open} />
      ) : (
        <BoardRow node={node} id={id} />
      )}
    </div>
  );
});

function More({ title }: { title: string }) {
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

function BoardRow({ node, id }: { node: BoardNode; id: string }) {
  const { href } = useTree();
  return (
    <div className={cx(styles['row'])} data-tree-row="">
      <a href={href(node.uid)} tabIndex={-1} draggable={false} className={cx(styles['face'])}>
        <Icon name="layout-dashboard" className={cx(styles['board'])} />
        <span id={`${id}-name`} className={cx(styles['name'])}>
          {node.title}
        </span>
      </a>
      <More title={node.title} />
    </div>
  );
}

function FolderRow({ node, id, open }: { node: FolderNode; id: string; open: boolean }) {
  const { view } = useTree();
  const way = useSyncExternalStore(view.subscribe, () => view.wayFrom(node.key));
  const rows = visibleNodes(node.items, view.isOpen).length;
  const moving = view.animate && rows <= MOVING_ROWS_MAX;
  const { inPage, phase } = useUnfold(open, moving);
  return (
    <>
      <div className={cx(styles['row'])} data-tree-row="">
        <span className={cx(styles['face'])}>
          <Icon name="chevron-right" className={cx(styles['chevron'])} />
          <FolderGlyph open={open} empty={node.items.length === 0} />
          <span id={`${id}-name`} className={cx(styles['name'])}>
            {node.title}
          </span>
        </span>
        <More title={node.title} />
      </div>
      {inPage && (
        <div className={cx(styles['unfold'])} data-phase={phase}>
          {node.items.length === 0 ? (
            <p className={cx(styles['empty'])}>{tt('empty')}</p>
          ) : (
            <div
              role="group"
              ref={(el) => {
                el?.style.setProperty('--rows', String(rows));
              }}
              className={cx(styles['group'], styles['rows'])}
            >
              <Rows items={node.items} way={way} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

export { Rows as TreeRows };
