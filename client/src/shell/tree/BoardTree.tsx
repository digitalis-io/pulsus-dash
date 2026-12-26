/**
 * The boards in the left menu as a tree of folders (#877, IA-006, IA-021, plan §4.5). Loaded on demand
 * by `BoardsNav`, with its menus and dialogs. The tree is one tab stop with the ARIA tree pattern's
 * keys; it handles the events of all rows (`TreeRows.tsx`), and `TreeView` holds what is open.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import { useHref, useNavigate } from 'react-router';
import { preloadRoute } from '../../app/routeModules';
import type { BoardTree as BoardTreeData } from '../../api/types';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { AnchoredTooltip } from '../../kit/Tooltip';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { safeStorage } from '../../theme/theme';
import { BOARD_LINK_STATE } from '../SidebarBoards';
import { useShellRoute } from '../useShellRoute';
import { rowOf, type TreeAsk } from './asks';
import { FolderGlyph } from './FolderGlyph';
import { buildModel, EMPTY_MODEL, pathText, type ParentNode, type TreeNode } from './model';
import { TreeView } from './openState';
import { tt } from './text';
import { TreeDialogs } from './TreeDialogs';
import { TreeMenu, type MenuFor } from './TreeMenu';
import { rowId, TreeContext, TreeRows } from './TreeRows';
import { TreeScroller } from './TreeScroller';
import { useUnfold } from './useUnfold';
import styles from './BoardTree.module.css';

/** The pointer or the focus rests on a row this long before its full path shows. */
const HINT_MS = 500;
/** A touch held this long opens the row's menu, unless it moved further than the slop. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 8;
/** Letters typed within this time are one search. */
const TYPED_MS = 700;
/** The note of what a change did stays this long. */
const NOTE_MS = 6_000;

function sessionStore(): Storage | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/** The "+" on the Boards row. */
export function AddButton({
  className,
  onAsk,
}: {
  className: string;
  onAsk: (ask: TreeAsk) => void;
}) {
  return (
    <MenuTrigger>
      <Button variant="ghost" aria-label={tt('add')} className={className}>
        <Icon name="plus" />
      </Button>
      <Popover placement="bottom start">
        <Menu aria-label={tt('add')}>
          <MenuItem
            icon={<Icon name="layout-dashboard" className={cx(styles['menuIcon'])} />}
            onAction={() => {
              onAsk({ kind: 'newBoard', parent: EMPTY_MODEL.areas[0] });
            }}
          >
            {tt('newBoard')}
          </MenuItem>
          <MenuItem
            icon={<FolderGlyph />}
            onAction={() => {
              onAsk({ kind: 'newFolder', parent: EMPTY_MODEL.areas[0] });
            }}
          >
            {tt('newFolder')}
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

export interface BoardTreeProps {
  readonly tenant: string;
  readonly tree: BoardTreeData;
  /** Boards is open in the menu. */
  readonly shown: boolean;
  /** Fold and unfold with motion: false until the user first presses. */
  readonly animate: boolean;
  /** The dialog asked for, by "+" or a row's menu. */
  readonly ask: TreeAsk | null;
  readonly onAsk: (ask: TreeAsk | null) => void;
  /** Whether a row of the tree, not Boards, is the current page. */
  readonly onMarked: (marked: boolean) => void;
  /** Focuses the Boards row: where the focus goes when no row is left for it. */
  readonly focusBoards: () => void;
}

export function BoardTree(p: BoardTreeProps) {
  const { tenant, tree, shown, ask, onAsk, onMarked, focusBoards } = p;
  const { routeId, uid } = useShellRoute();
  const { search } = useTimeContext();
  const navigate = useNavigate();
  const model = useMemo(() => buildModel(tree), [tree]);
  const [view] = useState(() => new TreeView(safeStorage(), sessionStore()));
  const current = routeId === 'board' ? (uid ?? null) : null;
  const { inPage, phase } = useUnfold(shown, p.animate);

  // The full address (with the app's base) without a router subscription in each row.
  const base = useHref({ pathname: `/t/${tenant}/board/`, search: '' });
  const query = contextSearchString(search);
  const context = useMemo(
    () => ({ view, href: (board: string) => `${base}${board}${query}` }),
    [view, base, query],
  );

  const row = useCallback(
    (key: string): HTMLElement | null => document.getElementById(rowId(key)),
    [],
  );
  const show = useCallback(
    (key: string, block: ScrollLogicalPosition): void => {
      // The row, not its item: an open folder's item is as tall as all it holds.
      row(key)?.firstElementChild?.scrollIntoView({ block });
    },
    [row],
  );
  const focus = useCallback(
    (key: string): void => {
      view.setActive(key);
      row(key)?.focus({ preventScroll: true });
      show(key, 'nearest');
    },
    [view, row, show],
  );

  /** A row to focus once it is in the tree: a folder just made. */
  const wanted = useRef<string | null>(null);
  /** The folder the open dialog has made: the focus is its, not the opener's. */
  const made = useRef<string | null>(null);
  useLayoutEffect(() => {
    const to = view.settle(model, current, shown);
    if (to !== null) show(to, 'center');
    const key = wanted.current;
    if (key !== null && view.node(key) !== null) {
      wanted.current = null;
      focus(key);
    }
  }, [view, model, current, shown, show, focus]);

  const marked = useSyncExternalStore(view.subscribe, () => view.marked !== null) && shown;
  useLayoutEffect(() => {
    onMarked(marked);
    return () => {
      onMarked(false);
    };
  }, [marked, onMarked]);

  const [note, setNote] = useState('');
  useEffect(() => {
    if (note === '') return undefined;
    const id = window.setTimeout(() => {
      setNote('');
    }, NOTE_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [note]);

  // The hint: the row's full path, once the pointer or the keyboard's focus rests on it.
  const [hint, setHint] = useState<{ readonly text: string; readonly el: Element } | null>(null);
  const hintTimer = useRef(0);
  const hintKey = useRef<string | null>(null);
  const endHint = useCallback((): void => {
    window.clearTimeout(hintTimer.current);
    hintKey.current = null;
    setHint(null);
  }, []);
  useEffect(() => endHint, [endHint]);
  const startHint = (node: TreeNode | null): void => {
    if (node?.key === hintKey.current) return;
    endHint();
    if (node === null) return;
    hintKey.current = node.key;
    hintTimer.current = window.setTimeout(() => {
      const el = row(node.key)?.firstElementChild;
      const name = document.getElementById(`${rowId(node.key)}-name`);
      if (el === null || el === undefined || name === null) return;
      // A short name at the top level already says it all.
      if (node.parent.kind === 'area' && name.scrollWidth <= name.clientWidth) return;
      setHint({ text: pathText(node), el });
    }, HINT_MS);
  };

  const [menu, setMenu] = useState<MenuFor | null>(null);
  const openMenu = (node: TreeNode, at: { x: number; y: number } | null): void => {
    endHint();
    focus(node.key);
    const li = row(node.key);
    const more = li?.querySelector('[data-tree-more]');
    if (li === null || more === null || more === undefined) return;
    setMenu({ node, li, more, at });
  };

  const nodeAt = (target: EventTarget): TreeNode | null => {
    const li = target instanceof Element ? target.closest<HTMLElement>('[data-tree-key]') : null;
    return view.node(li?.dataset['treeKey'] ?? null);
  };
  const setOpen = (nodes: readonly TreeNode[], open: boolean): void => {
    view.setOpen(
      nodes.filter((n) => n.kind === 'folder').map((n) => n.uid),
      open,
    );
  };
  const openBoard = (board: string): void => {
    void navigate(
      { pathname: `/t/${tenant}/board/${board}`, search: query },
      { state: BOARD_LINK_STATE },
    );
  };

  /** A touch that opened a menu must not also press the row under it. */
  const swallow = useRef(false);
  const press = useRef<{ readonly id: number; readonly x: number; readonly y: number } | null>(
    null,
  );
  const endPress = (): void => {
    if (press.current !== null) window.clearTimeout(press.current.id);
    press.current = null;
  };
  const onPointerDown = (e: PointerEvent): void => {
    swallow.current = false;
    endHint();
    endPress();
    const node = nodeAt(e.target);
    if (e.pointerType !== 'touch' || node === null) return;
    const [x, y] = [e.clientX, e.clientY];
    const id = window.setTimeout(() => {
      press.current = null;
      swallow.current = true;
      openMenu(node, { x, y });
    }, LONG_PRESS_MS);
    press.current = { id, x, y };
  };
  const onPointerMove = (e: PointerEvent): void => {
    const from = press.current;
    if (from !== null && Math.hypot(e.clientX - from.x, e.clientY - from.y) > LONG_PRESS_SLOP)
      endPress();
  };

  const onClick = (e: MouseEvent): void => {
    const node = nodeAt(e.target);
    if (node === null) return;
    if (swallow.current) {
      swallow.current = false;
      e.preventDefault();
      return;
    }
    if ((e.target as Element).closest('[data-tree-more]') !== null) {
      openMenu(node, null);
    } else if (node.kind === 'folder') {
      setOpen([node], !view.isOpen(node.uid));
    } else if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) {
      e.preventDefault();
      openBoard(node.uid);
    }
  };
  const onContextMenu = (e: MouseEvent): void => {
    const node = nodeAt(e.target);
    if (node === null) return;
    e.preventDefault();
    if (menu !== null) return;
    endPress();
    // From the keyboard there is no point: the menu opens at its button.
    openMenu(node, e.clientX === 0 && e.clientY === 0 ? null : { x: e.clientX, y: e.clientY });
  };

  const typed = useRef({ text: '', at: 0 });
  /** The next row whose name starts with what was typed, after `from`, round the end. */
  const typeAhead = (letter: string, from: TreeNode, rows: readonly TreeNode[]): void => {
    const now = performance.now();
    const text = (now - typed.current.at < TYPED_MS ? typed.current.text : '') + letter;
    typed.current = { text, at: now };
    // The same letter again goes on to the next row; more letters may stay on this one.
    const same = text === letter.repeat(text.length);
    const find = same ? letter : text;
    const at = rows.indexOf(from) + (same ? 1 : 0);
    const hit = [...rows.slice(at), ...rows.slice(0, at)].find((n) =>
      n.title.toLowerCase().startsWith(find),
    );
    if (hit !== undefined) focus(hit.key);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const node = nodeAt(e.target);
    if (node === null) return;
    endHint();
    const { key } = e;
    const enter = key === 'Enter' || key === ' ';
    // The button and the link inside a row keep their own keys.
    if (enter && e.target instanceof HTMLButtonElement) return;
    if (enter && key === 'Enter' && e.target instanceof HTMLAnchorElement) return;
    const newTab = e.ctrlKey || e.metaKey;
    if (e.altKey || (newTab && key !== 'Enter')) return;
    const rows = view.visible();
    const to = (n: TreeNode | undefined): void => {
      if (n !== undefined) focus(n.key);
    };
    const i = rows.findIndex((n) => n.key === node.key);
    const open = node.kind === 'folder' && view.isOpen(node.uid);
    if (key === 'ArrowDown') to(rows[i + 1]);
    else if (key === 'ArrowUp') to(rows[i - 1]);
    else if (key === 'Home') to(rows[0]);
    else if (key === 'End') to(rows.at(-1));
    else if (key === 'ArrowRight') {
      if (node.kind === 'folder' && !open) setOpen([node], true);
      else if (node.kind === 'folder') to(node.items[0]);
    } else if (key === 'ArrowLeft') {
      if (open) setOpen([node], false);
      else if (node.parent.kind === 'folder') to(node.parent);
    } else if (enter && node.kind === 'folder') setOpen([node], !open);
    else if (enter && newTab) window.open(context.href(node.uid), '_blank', 'noopener');
    else if (enter) openBoard(node.uid);
    else if (key === '*') setOpen(node.parent.items, true);
    else if (key === 'F2') {
      onAsk(
        node.kind === 'folder' ? { kind: 'renameFolder', node } : { kind: 'renameBoard', node },
      );
    } else if (key === 'Delete') {
      onAsk(
        node.kind === 'folder' ? { kind: 'deleteFolder', node } : { kind: 'deleteBoard', node },
      );
    } else if (key === 'ContextMenu' || (key === 'F10' && e.shiftKey)) openMenu(node, null);
    else if (key.length === 1) typeAhead(key.toLowerCase(), node, rows);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onFocus = (e: FocusEvent): void => {
    const node = nodeAt(e.target);
    if (node === null) return;
    view.setActive(node.key);
    if (e.target.matches(':focus-visible')) startHint(node);
  };

  const refocus = useRef(0);
  useEffect(
    () => () => {
      window.clearTimeout(refocus.current);
    },
    [],
  );
  /** After a dialog: the focus goes back to its row, else the folder around it, else Boards. */
  const closeAsk = (): void => {
    const from = ask === null ? null : rowOf(ask);
    onAsk(null);
    // After the dialog's own restore, which is in an animation frame.
    requestAnimationFrame(() => {
      refocus.current = window.setTimeout(() => {
        const to = made.current;
        made.current = null;
        if (to !== null) {
          if (row(to) !== null) focus(to);
          return;
        }
        const now = document.activeElement;
        if (now !== null && now !== document.body && now.isConnected) return;
        for (
          let n: ParentNode | TreeNode | null = from;
          n !== null && n.kind !== 'area';
          n = n.parent
        ) {
          if (row(n.key) !== null) {
            focus(n.key);
            return;
          }
        }
        focusBoards();
      }, 0);
    });
  };

  return (
    <>
      {inPage && (
        <div className={cx(styles['unfold'])} data-phase={phase} id="board-tree">
          <div className={cx(styles['group'], styles['body'])}>
            {model.areas.every((a) => a.items.length === 0) ? (
              <div className={cx(styles['none'])}>
                {tt('none')}
                <Button
                  onPress={() => {
                    onAsk({ kind: 'newBoard', parent: EMPTY_MODEL.areas[0] });
                  }}
                >
                  {tt('newBoard')}
                </Button>
              </div>
            ) : (
              <TreeScroller>
                <TreeContext value={context}>
                  <div
                    role="tree"
                    tabIndex={-1}
                    aria-label={tt('tree')}
                    className={cx(styles['tree'])}
                    onClick={onClick}
                    onContextMenu={onContextMenu}
                    onKeyDown={onKeyDown}
                    onFocus={onFocus}
                    onBlur={endHint}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endPress}
                    onPointerCancel={endPress}
                    onPointerEnter={() => {
                      preloadRoute('board');
                    }}
                    onPointerOver={(e) => {
                      if (e.pointerType === 'mouse' && menu === null) startHint(nodeAt(e.target));
                    }}
                    onPointerLeave={endHint}
                  >
                    {model.areas.map((a) => (
                      <TreeRows key={a.key} items={a.items} way={null} />
                    ))}
                  </div>
                </TreeContext>
                {tree.truncated && <p className={cx(styles['cut'])}>{tt('cut')}</p>}
              </TreeScroller>
            )}
            <p role="status" className={cx(styles['note'])}>
              {note}
            </p>
          </div>
        </div>
      )}
      {hint !== null && <AnchoredTooltip label={hint.text} anchor={hint.el} />}
      {menu !== null && (
        <TreeMenu
          menu={menu}
          tenant={tenant}
          href={context.href}
          onAsk={onAsk}
          onNote={setNote}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
      {ask !== null && (
        <TreeDialogs
          ask={ask}
          tenant={tenant}
          model={model}
          whole={!tree.truncated}
          current={current}
          onClose={closeAsk}
          onDone={(text, folder) => {
            setNote(text);
            if (folder === undefined) return;
            // A new folder shows, and takes the focus, once the tree has it.
            wanted.current = made.current = `f:${folder.uid}`;
            view.setOpen([folder.parent], true);
          }}
        />
      )}
    </>
  );
}
