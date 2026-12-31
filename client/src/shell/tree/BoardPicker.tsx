/**
 * The boards to choose one from, in their folders under Shared and Personal, with a search over them. A word of a folder's name
 * finds the boards in it. Folders without boards aren't there: nothing can be chosen in them.
 */
import { useCallback, useMemo } from 'react';
import { cx } from '../../kit/cx';
import { fold, FOUND_MAX } from './filter';
import { TreePicker, type Rows } from './FolderPicker';
import type { BoardNode, RowNode, TreeModel, TreeNode } from './model';
import { tt } from './text';
import styles from './FolderPicker.module.css';

const BOARD_ONLY = (r: RowNode): string | null => (r.kind === 'board' ? null : '');

/** The boards that have every word of `query` in their name or in those around them; so many of an area are drawn. */
export function boardRows(model: TreeModel, query: string): Rows<BoardNode> {
  const words = query.split(/\s+/).filter((w) => w !== '');
  const rows: RowNode[] = [];
  const hits: BoardNode[] = [];
  let n = 0;
  for (const area of model.shown) {
    let left = FOUND_MAX;
    /** `around`: the folded names on the way to these. */
    const walk = (items: readonly TreeNode[], around: string): RowNode[] =>
      items.flatMap((item): RowNode[] => {
        const names = `${around}\n${fold(item.title)}`;
        if (item.kind === 'folder') {
          const inner = walk(item.items, names);
          return inner.length === 0 ? [] : [item, ...inner];
        }
        if (!words.every((w) => names.includes(w))) return [];
        n += 1;
        if (left === 0) return [];
        left -= 1;
        hits.push(item);
        return [item];
      });
    const inner = walk(area.items, '');
    if (inner.length > 0) rows.push(area, ...inner);
  }
  return { rows, hits, n };
}

export function BoardPicker({
  label,
  search,
  model,
  whole,
  takesFocus,
  value,
  onChange,
}: {
  label: string;
  /** The name of the search field. */
  search: string;
  model: TreeModel;
  /** The server has listed every board. */
  whole: boolean;
  /** Asked as it opens: whether the search takes the focus. */
  takesFocus: () => boolean;
  /** The key of the board chosen. */
  value: string | null;
  onChange: (board: BoardNode | null) => void;
}) {
  const rowsFor = useCallback((query: string) => boardRows(model, query), [model]);
  const first = useMemo(() => rowsFor('').hits[0]?.key ?? '', [rowsFor]);
  return (
    <TreePicker
      id="board-picker-label"
      label={label}
      filter={search}
      rowsFor={rowsFor}
      value={value}
      start={first}
      blocked={BOARD_ONLY}
      onChange={onChange}
      takesFocus={takesFocus}
      steady
      note={whole ? null : <p className={cx(styles['more'])}>{tt('cut')}</p>}
    />
  );
}
