/**
 * A log row's tree (T26-007, T26-008; #369): the disclosure button in the row's 24 px slot, the
 * tree of 20 px node rows under the line, its keys, and the exact height of an open unwrapped row.
 * The tree is a flat `tree` of `treeitem`s with `aria-level`, `aria-setsize` and `aria-posinset`;
 * every node is a text node (T18-013). Where the page filters by fields (`lineActions.ts`), each value has Only and Not, by
 * `o` and `x` too. Both lists use these, over the pager's open state
 * (`expand.ts`) and structured cache (`structured.ts`).
 */
import {
  useLayoutEffect,
  useRef,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { formatLogTime } from '../i18n/format';
import { t } from '../i18n/t';
import { Icon } from '../kit/Icon';
import { cx } from '../kit/cx';
import { size, space } from '../styles/tokens';
import type { ExpandState, RowOpen } from './expand';
import { useLineActions } from './lineActions';
import type { LogRow } from './logBuffer';
import { LogRowContent } from './logRow';
import {
  TREE_ROWS,
  hasTree,
  prettyOf,
  structOf,
  treeRows,
  type Structured,
  type TreeRow,
} from './structured';
import styles from './LogStream.module.css';

const ROW_PX = size['log-row'];
const NODE_PX = size['log-tree-row'];
/** The space under an open row's tree. */
const TREE_PAD_PX = space['1'];
/** A tree opened this long ago fades its first rows in (a row scrolled back into view does not). */
const FRESH_MS = 300;

/** The height of an unwrapped row whose tree has `nodes` rows: `24 + 20 × min(nodes, 100) + 4`. */
export function openRowPx(nodes: number): number {
  return ROW_PX + NODE_PX * Math.min(nodes, TREE_ROWS) + TREE_PAD_PX;
}

interface Tree {
  readonly s: Structured;
  readonly rows: readonly TreeRow[];
}

/** Per open-row state object (a new one with every change): its tree's rows. */
const treeCache = new WeakMap<RowOpen, Tree>();

/** The tree of an open row, else null. */
export function openTree(x: ExpandState, pager: object, row: LogRow): Tree | null {
  const open = x.rowOf(row.ord);
  if (open === undefined) return null;
  const s = structOf(pager, row.ord, row.line);
  const hit = treeCache.get(open);
  if (hit?.s === s) return hit;
  const tree = { s, rows: treeRows(s, open.open, open.shown) };
  treeCache.set(open, tree);
  return tree;
}

/**
 * The extra pixels of an open row's tree (`openRowPx(n) − 24`), 0 when closed: what a list adds to a
 * row's height or estimate.
 */
export function treeExtraPx(x: ExpandState, pager: object, row: LogRow | null): number {
  if (row === null || !x.isOpen(row.ord)) return 0;
  const n = openTree(x, pager, row)?.rows.length ?? 0;
  return n === 0 ? 0 : openRowPx(n) - ROW_PX;
}

const rowOfEl = (el: Element): HTMLElement | null => el.closest<HTMLElement>('[data-log-row]');

/**
 * → and ← on a focused row (T26-008): → opens a structured row, → on an open row focuses its first
 * node, ← closes an open row. True when the key was handled.
 */
export function rowArrowKey(
  e: ReactKeyboardEvent<HTMLElement>,
  x: ExpandState,
  pager: object,
  row: LogRow,
): boolean {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return false;
  if (!hasTree(structOf(pager, row.ord, row.line))) return false;
  const open = x.isOpen(row.ord);
  if (e.key === 'ArrowLeft') {
    if (!open) return false;
    e.preventDefault();
    x.setRow(row.ord, false);
    return true;
  }
  e.preventDefault();
  if (!open) x.setRow(row.ord, true);
  else e.currentTarget.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
  return true;
}

/** The 24 px disclosure slot after the level tag (T26-007): a button on structured rows only. */
export function DisclosureSlot(props: {
  readonly x: ExpandState;
  readonly pager: object;
  readonly row: LogRow;
}): JSX.Element {
  const { x, pager, row } = props;
  const structured = hasTree(structOf(pager, row.ord, row.line));
  const open = structured && x.isOpen(row.ord);
  return (
    <span className={cx(styles['slot'])} data-log-disclosure-slot="">
      {structured && (
        <button
          type="button"
          className={cx(styles['disclosure'])}
          data-log-disclosure=""
          // The row is the keyboard stop: → and ← open and close it (T26-008).
          tabIndex={-1}
          aria-expanded={open}
          aria-label={t(open ? 'logs.tree.collapse' : 'logs.tree.expand')}
          onClick={(e: ReactMouseEvent<HTMLButtonElement>) => {
            // A press toggles the row and never inspects it.
            e.stopPropagation();
            x.setRow(row.ord, !open);
          }}
        >
          <Icon name="chevron-right" />
        </button>
      )}
    </span>
  );
}

/** What a value's text is, for its colour: strings, numbers and literals as JSON has them. */
function valueKind(
  r: TreeRow,
  json: boolean,
): 'string' | 'number' | 'literal' | 'summary' | 'text' {
  if (r.container !== null) return 'summary';
  if (!json) return 'text';
  const c = r.value.charCodeAt(0);
  if (c === 0x22) return 'string';
  return c === 0x2d || (c >= 0x30 && c <= 0x39) ? 'number' : 'literal';
}

/** `aria-setsize` and `aria-posinset` of each row among its siblings (the rows of its parent). */
function positions(rows: readonly TreeRow[]): { set: Int32Array; pos: Int32Array } {
  const parent = new Int32Array(rows.length);
  const pos = new Int32Array(rows.length);
  const count = new Map<number, number>();
  /** `last[d − 1]`: the latest row at depth d. */
  const last: number[] = [];
  rows.forEach((r, i) => {
    last.length = r.depth - 1;
    const p = r.depth > 1 ? (last[r.depth - 2] ?? -1) : -1;
    last[r.depth - 1] = i;
    parent[i] = p;
    const n = (count.get(p) ?? 0) + 1;
    count.set(p, n);
    pos[i] = n;
  });
  const set = new Int32Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) set[i] = count.get(parent[i] ?? -1) ?? 0;
  return { set, pos };
}

/** Node keys: the path, and a count for duplicate members (JSON keeps them). */
function nodeKeys(rows: readonly TreeRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = r.more > 0 ? `${r.path}\u0000more` : r.path;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}\u0000${String(n)}`;
  });
}

/** The tree under an open row's line (T26-007, T26-008). */
export function LogTree(props: {
  readonly x: ExpandState;
  readonly row: LogRow;
  readonly tree: Tree;
  readonly tz: string;
  /** Aligns depth 1 with the timestamp: after the level tag, or with no tag (#298). */
  readonly level: 'tag' | 'none';
}): JSX.Element {
  const { x, row, tree, tz, level } = props;
  const rows = tree.rows;
  const ref = useRef<HTMLDivElement | null>(null);
  const keys = nodeKeys(rows);
  const { set, pos } = positions(rows);
  /** The node to focus after the next commit (a page shown, a container opened). */
  const focusNext = useRef<number | null>(null);
  /** The node keys of the previous commit: null before the first. */
  const seen = useRef<ReadonlySet<string> | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    // Node rows that are new fade in: all of them when the row has just been opened (not when it
    // scrolls back into view), else those not in the previous commit.
    const prev = seen.current;
    const all = prev === null && x.openedWithin(row.ord, FRESH_MS);
    for (const n of el.children) {
      if (!(n instanceof HTMLElement)) continue;
      // Indent per depth through CSSOM (T08-023).
      n.style.setProperty('--depth', n.dataset['depth'] ?? '1');
      const k = n.dataset['key'] ?? '';
      if (all || (prev !== null && !prev.has(k))) n.dataset['fresh'] = '';
      else delete n.dataset['fresh'];
    }
    seen.current = new Set(keys);
    const i = focusNext.current;
    focusNext.current = null;
    if (i !== null) el.querySelector<HTMLElement>(`[data-node="${String(i)}"]`)?.focus();
  });

  // What each value is for a query, where the page can filter by it.
  const actions = useLineActions();
  const outer = new Set(
    actions === null ? [] : [row.stream.labels, row.metadata ?? {}].flatMap(Object.keys),
  );
  const fieldAt = (r: TreeRow) =>
    actions === null || r.container !== null || r.more > 0
      ? null
      : actions.fieldAt(tree.s, r.path, outer);
  const filterBy = (r: TreeRow, not: boolean): boolean => {
    const f = fieldAt(r);
    if (f === null) return false;
    actions?.filter(f.ref, f.value, not);
    return true;
  };

  const nodeAt = (i: number): HTMLElement | null =>
    ref.current?.querySelector<HTMLElement>(`[data-node="${String(i)}"]`) ?? null;
  const focusAt = (i: number): void => {
    nodeAt(Math.max(0, Math.min(rows.length - 1, i)))?.focus();
  };
  const toRow = (): void => {
    const el = ref.current;
    if (el !== null) rowOfEl(el)?.focus();
  };
  const activate = (i: number): void => {
    const r = rows[i];
    if (r === undefined) return;
    if (r.more > 0) {
      focusNext.current = i;
      x.showMore(row.ord, r.path);
    } else if (r.container !== null) {
      x.toggleNode(row.ord, r.path);
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const node = (e.target as Element).closest<HTMLElement>('[data-node]');
    if (node === null) return;
    const i = Number(node.dataset['node']);
    const r = rows[i];
    if (r === undefined) return;
    let handled = true;
    switch (e.key) {
      case 'ArrowDown':
        focusAt(i + 1);
        break;
      case 'ArrowUp':
        focusAt(i - 1);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(rows.length - 1);
        break;
      case 'ArrowRight':
        if (r.container !== null && !r.open) x.toggleNode(row.ord, r.path, true);
        else if (r.open && (rows[i + 1]?.depth ?? 0) > r.depth) focusAt(i + 1);
        break;
      case 'ArrowLeft':
        if (r.open) {
          x.toggleNode(row.ord, r.path, false);
        } else if (r.depth <= 1) {
          toRow();
        } else {
          let p = i - 1;
          while (p >= 0 && (rows[p]?.depth ?? 0) >= r.depth) p -= 1;
          focusAt(p);
        }
        break;
      case 'Enter':
        if (r.more > 0) activate(i);
        else handled = false;
        break;
      case 'Escape':
        toRow();
        break;
      case 'o':
      case 'x':
        handled = !(e.ctrlKey || e.metaKey || e.altKey) && filterBy(r, e.key === 'x');
        break;
      default:
        handled = false;
    }
    if (!handled) return;
    // Keys in the tree never reach the row, the list or the page's Esc ladder (T25-007).
    e.preventDefault();
    e.stopPropagation();
  };

  const onClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    // A press in the tree never inspects the row.
    e.stopPropagation();
    const node = (e.target as Element).closest<HTMLElement>('[data-node]');
    if (node !== null) activate(Number(node.dataset['node']));
  };

  const json = tree.s.kind === 'json';
  const label = t('logs.tree.label', { time: formatLogTime(Number(row.tsNs / 1_000_000n), tz) });
  return (
    <div
      ref={ref}
      className={cx(styles['tree'])}
      data-log-tree=""
      data-log-nested=""
      data-inset={level}
      role="tree"
      // Focus is on its nodes; the tree itself is reached by → from the row (T26-008).
      tabIndex={-1}
      aria-label={label}
      onKeyDown={onKeyDown}
      onClick={onClick}
    >
      {rows.map((r, i) => {
        const k = keys[i] ?? String(i);
        const kind = valueKind(r, json);
        const field = fieldAt(r);
        return (
          <div
            key={k}
            className={cx(
              styles['node'],
              r.more > 0 && styles['more'],
              r.container !== null && styles['branch'],
            )}
            data-node={i}
            data-key={k}
            data-depth={r.depth}
            // A tree without selection: nodes carry no aria-selected (ARIA 1.2 does not require it).
            // eslint-disable-next-line jsx-a11y/role-has-required-aria-props
            role="treeitem"
            tabIndex={-1}
            aria-level={r.depth}
            aria-setsize={set[i]}
            aria-posinset={pos[i]}
            aria-expanded={r.container === null ? undefined : r.open}
          >
            <span className={cx(styles['twisty'])} aria-hidden="true">
              {r.container !== null && <Icon name="chevron-right" />}
            </span>
            {r.more > 0 ? (
              r.value
            ) : (
              <>
                <span className={cx(styles['key'])}>{r.key}</span>
                {r.value === '' ? null : (
                  <>
                    {': '}
                    <span className={cx(styles['value'])} data-kind={kind}>
                      {r.value}
                    </span>
                  </>
                )}
                {actions !== null && field !== null && (
                  <actions.Buttons
                    field={field.ref.name}
                    value={field.value}
                    keys
                    onPick={(not) => {
                      filterBy(r, not);
                    }}
                  />
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A row's children: the content with its disclosure slot, and under it the tree when the row is
 * open (the content then sits in a 24 px line of its own, or the printed lines of a prettified
 * row). With `prettify` a JSON line shows its printed text (T26-009); the tree, Filter lines and
 * the Inspector keep the raw line.
 */
export function RowBody(props: {
  readonly x: ExpandState;
  readonly pager: object;
  readonly row: LogRow;
  readonly tz: string;
  readonly match: boolean;
  readonly mute: boolean;
  readonly level: 'tag' | 'none';
  readonly rowLabels: readonly string[];
  /** Prettify JSON (T26-009). */
  readonly prettify: boolean;
  /** The lines a dedupe group stands for (T26-024); absent or 1 without a badge. */
  readonly dupes?: number;
  readonly dupesSimilar?: boolean;
  /** The line scrolls inside its row (wrap, or a long printed row): `data-log-nested`. */
  readonly nested?: boolean;
  /** The range that the list is of. */
  readonly rangeMs: number;
  /** On a phone: the time is as short as the range allows. */
  readonly isShort: boolean;
}): JSX.Element {
  const { x, pager, row, tz, match, mute, level, rowLabels, prettify, dupes, dupesSimilar } = props;
  const printed = prettify ? prettyOf(pager, row.ord, row.line) : null;
  const content = (
    <LogRowContent
      row={row}
      tz={tz}
      match={match}
      mute={mute}
      level={level}
      rowLabels={rowLabels}
      slot={<DisclosureSlot x={x} pager={pager} row={row} />}
      {...(printed === null ? {} : { text: printed })}
      {...(dupes === undefined ? {} : { dupes, dupesSimilar: dupesSimilar ?? false })}
      nested={props.nested ?? false}
      rangeMs={props.rangeMs}
      isShort={props.isShort}
    />
  );
  const tree = openTree(x, pager, row);
  if (tree === null || tree.rows.length === 0) return content;
  return (
    <>
      <div className={cx(styles['rowLine'])}>{content}</div>
      <LogTree x={x} row={row} tree={tree} tz={tz} level={level} />
    </>
  );
}
