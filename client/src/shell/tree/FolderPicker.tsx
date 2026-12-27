/**
 * The folders as a tree to choose one from (#877, "Move to…"): all open, under the area they are in.
 * A folder that can't be chosen says why. The selection follows the arrow keys, which pass over none:
 * a folder that can't be chosen takes the focus, so its reason is read, and leaves nothing chosen.
 * Enter sends the form around it.
 */
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cx } from '../../kit/cx';
import { AreaGlyph, FolderGlyph } from './FolderGlyph';
import { allFolders, areaOf, type AreaNode, type ParentNode } from './model';
import styles from './FolderPicker.module.css';

export function FolderPicker({
  label,
  areas,
  value,
  start,
  blocked,
  onChange,
}: {
  label: string;
  areas: readonly AreaNode[];
  value: string | null;
  /** The folder that has the focus first. */
  start: string;
  /** Why something can't move there, else null. */
  blocked: (to: ParentNode) => string | null;
  onChange: (to: ParentNode | null) => void;
}) {
  const rows = areas.flatMap((a): ParentNode[] => [a, ...allFolders(a.items)]);
  const list = useRef<HTMLDivElement>(null);
  const [stop, setStop] = useState(start);
  const at = Math.max(
    0,
    rows.findIndex((r) => r.uid === stop),
  );
  useLayoutEffect(() => {
    const el = list.current?.children[at];
    el?.scrollIntoView({ block: 'nearest' });
    if (list.current?.contains(document.activeElement) === true) (el as HTMLElement).focus();
  }, [at]);
  const choose = (r: (typeof rows)[number] | undefined): void => {
    if (r === undefined) return;
    setStop(r.uid);
    onChange(blocked(r) === null ? r : null);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const { key } = e;
    if (key === 'ArrowDown') choose(rows[at + 1]);
    else if (key === 'ArrowUp') choose(rows[at - 1]);
    else if (key === 'Home') choose(rows[0]);
    else if (key === 'End') choose(rows.at(-1));
    else if (key === ' ') choose(rows[at]);
    else if (key === 'Enter') list.current?.closest('form')?.requestSubmit();
    else if (key.length === 1) {
      const after = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
      choose(after.find((r) => r.title.toLowerCase().startsWith(key.toLowerCase())));
    } else return;
    e.preventDefault();
  };
  return (
    <div className={cx(styles['field'])}>
      <span className={cx(styles['label'])} id="folder-picker-label">
        {label}
      </span>
      <div
        ref={list}
        role="tree"
        tabIndex={-1}
        aria-labelledby="folder-picker-label"
        className={cx(styles['list'])}
        onKeyDown={onKeyDown}
      >
        {rows.map((r, i) => {
          const why = blocked(r);
          return (
            <div
              key={r.uid}
              role="treeitem"
              tabIndex={i === at ? 0 : -1}
              aria-level={r.level + 1}
              data-depth={r.level}
              aria-selected={value === r.uid}
              aria-disabled={why !== null}
              className={cx(styles['row'])}
              onClick={() => {
                choose(r);
              }}
              onKeyDown={undefined}
            >
              {r.kind === 'area' ? (
                <AreaGlyph personal={r.personal} />
              ) : (
                // Chosen, it has the colour of the text on the row's fill.
                <FolderGlyph
                  open={value === r.uid}
                  personal={areaOf(r).personal && value !== r.uid}
                />
              )}
              <span className={cx(styles['name'])}>{r.title}</span>{' '}
              {why !== null && <span className={cx(styles['why'])}>{why}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
