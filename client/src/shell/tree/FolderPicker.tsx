/**
 * A tree to choose one thing from, all of it open: the folders ("Move to…", #877), each under the area it is in, or the boards
 * of the PromQL page's "Add to a board". What can't be chosen says why, or is only there to show where the others are. The
 * selection follows the arrow keys, which pass over none: a row that can't be chosen takes the focus, so it is read, and leaves
 * nothing chosen. Enter sends the form around it. With many rows there is a filter over them (#877 part 2).
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { fold } from './filter';
import { FilterField } from './FilterField';
import { AreaGlyph, FolderGlyph } from './FolderGlyph';
import {
  allFolders,
  ancestors,
  areaOf,
  type AreaNode,
  type ParentNode,
  type RowNode,
} from './model';
import { tt } from './text';
import styles from './FolderPicker.module.css';

/** So many places are seen at a glance, and need no filter. */
const GLANCE_MAX = 10;

/** The rows that a tree shows for the words typed ('' for none, folded). */
export interface Rows<R extends RowNode> {
  readonly rows: readonly (R | RowNode)[];
  /** What was looked for, in order; `n`: all of it, drawn or not. */
  readonly hits: readonly R[];
  readonly n: number;
}

export function TreePicker<R extends RowNode>({
  id,
  label,
  filter,
  rowsFor,
  value,
  start,
  blocked,
  onChange,
  takesFocus,
  steady = false,
  note = null,
}: {
  /** Of its label. */
  id: string;
  label: string;
  /** The name of the filter; null: too few rows for one. */
  filter: string | null;
  rowsFor: (query: string) => Rows<R>;
  /** The key of the row chosen. */
  value: string | null;
  /** The key of the row that has the focus first. */
  start: string;
  /** Why something can't be chosen; '' for what is only there to show where others are; null: it can. */
  blocked: (to: RowNode) => string | null;
  onChange: (to: R | null) => void;
  /** Asked as it opens: whether the filter takes the focus; absent: no. */
  takesFocus?: () => boolean;
  /** It keeps its height, whatever is found. */
  steady?: boolean;
  /** Below the rows. */
  note?: ReactNode;
}) {
  const [text, setText] = useState('');
  const query = fold(text.trim());
  const { rows, hits, n } = useMemo(() => rowsFor(query), [rowsFor, query]);
  const list = useRef<HTMLDivElement>(null);
  const [stop, setStop] = useState(start);
  const at = Math.max(
    0,
    rows.findIndex((r) => r.key === stop),
  );
  useLayoutEffect(() => {
    const el = list.current?.children[at];
    el?.scrollIntoView({ block: 'nearest' });
    if (list.current?.contains(document.activeElement) === true) (el as HTMLElement).focus();
  }, [at]);
  const choose = (r: (typeof rows)[number] | undefined): void => {
    if (r === undefined) return;
    setStop(r.key);
    // Whatever isn't blocked is one of those to choose from.
    onChange(blocked(r) === null ? (r as R) : null);
  };
  const first = (): void => {
    const to = query === '' ? rows[at] : hits[0];
    if (to === undefined) return;
    // It is drawn: these are the rows of what is typed.
    (list.current?.children[rows.indexOf(to)] as HTMLElement | undefined)?.focus();
    choose(to);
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
      <span className={cx(styles['label'])} id={id}>
        {label}
      </span>
      {filter !== null && (
        <FilterField
          label={filter}
          {...(takesFocus && { takesFocus })}
          text={text}
          count={query === '' ? null : n}
          onText={(next) => {
            setText(next);
            // Nothing moves to where it can't be seen.
            onChange(null);
          }}
          onClear={() => {
            setText('');
            onChange(null);
          }}
          onDown={first}
          onEnter={() => {
            // A key held down since the menu chooses nothing.
            if (query !== '') first();
          }}
        />
      )}
      <div
        ref={list}
        role="tree"
        tabIndex={-1}
        aria-labelledby={id}
        className={cx(styles['list'], steady && styles['steady'])}
        onKeyDown={onKeyDown}
      >
        {rows.map((r, i) => {
          const why = blocked(r);
          return (
            <div
              key={r.key}
              role="treeitem"
              tabIndex={i === at ? 0 : -1}
              aria-level={r.level + 1}
              data-depth={r.level}
              aria-selected={value === r.key}
              {...(why === '' ? {} : { 'aria-disabled': why !== null })}
              className={cx(styles['row'])}
              onClick={() => {
                choose(r);
              }}
              onKeyDown={undefined}
            >
              {r.kind === 'area' ? (
                <AreaGlyph personal={r.personal} />
              ) : r.kind === 'board' ? (
                <Icon
                  name="layout-dashboard"
                  className={cx(value === r.key ? undefined : styles['board'])}
                />
              ) : (
                // Chosen, it has the colour of the text on the row's fill.
                <FolderGlyph
                  open={value === r.key}
                  personal={areaOf(r).personal && value !== r.key}
                />
              )}
              <span className={cx(styles['name'])}>{r.title}</span>{' '}
              {why !== null && why !== '' && <span className={cx(styles['why'])}>{why}</span>}
            </div>
          );
        })}
      </div>
      {steady && query !== '' && n === 0 && (
        <p className={cx(styles['nothing'])} aria-hidden="true">
          {tt('filter.nothing')}
        </p>
      )}
      {hits.length < n && <p className={cx(styles['more'])}>{tt('filter.more')}</p>}
      {note}
    </div>
  );
}

export function FolderPicker({
  areas,
  ...p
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
  const all = useMemo(
    () => areas.flatMap((a): ParentNode[] => [a, ...allFolders(a.items)]),
    [areas],
  );
  const rowsFor = useCallback(
    (query: string): Rows<ParentNode> => {
      if (query === '') return { rows: all, hits: [], n: 0 };
      const hits = all.filter((r) => fold(r.title).includes(query));
      /** The matches, with what is around them. */
      const near = new Set(hits.flatMap((r) => [r, areaOf(r), ...ancestors(r)].map((n) => n.key)));
      return { rows: all.filter((r) => near.has(r.key)), hits, n: hits.length };
    },
    [all],
  );
  const keyOf = (uid: string | null) => all.find((r) => r.uid === uid)?.key ?? null;
  return (
    <TreePicker
      {...p}
      value={keyOf(p.value)}
      start={keyOf(p.start) ?? ''}
      id="folder-picker-label"
      filter={all.length > GLANCE_MAX ? tt('filter.folders') : null}
      rowsFor={rowsFor}
      blocked={(r) => (r.kind === 'board' ? '' : p.blocked(r))}
    />
  );
}
