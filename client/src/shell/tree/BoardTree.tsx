/**
 * The boards in the left menu as a tree of folders (#877, IA-006, IA-021, plan §4.5) in the areas Shared
 * and Personal (#879, IA-029). Loaded on demand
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
import { useCan } from '../../app/can';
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
import { t } from '../../i18n/t';
import { LazyDialog } from '../../pages/board/lazyDialog';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { size, space } from '../../styles/tokens';
import { reducedMotion } from '../../theme/motion';
import { safeStorage } from '../../theme/theme';
import { BOARD_LINK_STATE, useBoardTree } from '../SidebarBoards';
import { useShellRoute } from '../useShellRoute';
import { rowOf, type TreeAsk } from './asks';
import { preloadTreeDialogs, treeDialogsLoader } from './dialogs';
import { AreaGlyph, FolderGlyph } from './FolderGlyph';
import { around, buildModel, EMPTY_MODEL, parentAt, pathText, type RowNode } from './model';
import type { Moved } from './moves';
import { TreeView } from './openState';
import { tt } from './text';
import { TreeMenu, type MenuFor } from './TreeMenu';
import { TreeNote, type Note } from './TreeNote';
import { rowId, TreeContext, TreeRows } from './TreeRows';
import { TreeScroller } from './TreeScroller';
import { useUndo } from './useUndo';
import { useUnfold } from './useUnfold';
import styles from './BoardTree.module.css';

/** The pointer or the focus rests on a row this long before its full path shows. */
const HINT_MS = 500;
/** A touch held this long opens the row's menu, unless it moved further than the slop. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 8;
/** Letters typed within this time are one search. */
const TYPED_MS = 700;
/** How often to look whether a menu or dialog on its way out has gone. */
const EXIT_POLL_MS = 16;

function sessionStore(): Storage | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/** The dialog's title, while its chunk loads. */
function dialogTitle(ask: TreeAsk): string {
  switch (ask.kind) {
    case 'newFolder':
      return tt('folder.new');
    case 'renameFolder':
      return tt('folder.rename');
    case 'deleteFolder':
      return tt('folder.delete');
    case 'move':
      return tt('move.title', { title: ask.node.title });
    case 'newBoard':
      return t('boards.newTitle');
    case 'import':
      return tt('import.title');
    case 'importReport':
      return tt('import.report');
    case 'renameBoard':
      return t('boards.renameTitle');
    case 'deleteBoard':
      return t('boards.deleteTitle');
  }
}

/** Nothing has the focus: what had it is gone. */
function focusLost(): boolean {
  const now = document.activeElement;
  return now === null || now === document.body || !now.isConnected;
}

/**
 * The row is wholly in view: not under a faded edge, where more rows follow, nor under the row of its
 * area, which stays at the top, or Personal's at the bottom.
 */
function inView(area: Element, line: Element): boolean {
  const held = size.control;
  const pinned = area.parentElement?.hasAttribute('data-pinned') === true ? held : 0;
  const [a, r] = [area.getBoundingClientRect(), line.getBoundingClientRect()];
  const below = area.scrollHeight - area.clientHeight - area.scrollTop;
  const top = a.top + (area.scrollTop > 0 ? held + space[2] : 0);
  const bottom = a.bottom - (below > 1 ? pinned + space[2] : 0);
  return r.height > 0 && r.top >= top - 1 && r.bottom <= bottom + 1;
}

/** The row's key, then those of the folders and the area around it, the nearest first. */
const keysFrom = (node: RowNode): string[] => [
  node.key,
  ...around(node)
    .reverse()
    .map((f) => f.key),
];

const NO_NOTE: Note = { text: '' };

/** An Undo that waits for an answer nobody was asked for: it is offered again. */
const unfinished = (undo: Moved): Note => ({
  text: tt('did.undoLater', { title: undo.node.title }),
  undo,
});

/** What an Undo said once the menu was collapsed: the tree says it when it is back. */
let unsaid: { readonly tenant: string; readonly note: Note } | null = null;

/** The "+" on the Boards row, once there is a tree to add to. */
export function AddButton({
  tenant,
  className,
  onAsk,
}: {
  tenant: string;
  className: string;
  onAsk: (ask: TreeAsk) => void;
}) {
  const mayWrite = useCan('board.write');
  const ready = useBoardTree(tenant, false).data !== undefined && mayWrite;
  if (!ready) return null;
  return (
    <MenuTrigger
      onOpenChange={(open) => {
        if (open) preloadTreeDialogs();
      }}
    >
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
          <MenuItem
            icon={<Icon name="import" className={cx(styles['menuIcon'])} />}
            onAction={() => {
              onAsk({ kind: 'import', parent: EMPTY_MODEL.areas[0] });
            }}
          >
            {tt('import')}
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
  /** Opens Boards in the menu. */
  readonly onShow: () => void;
  /** Focuses the Boards row: where the focus goes when no row is left for it. */
  readonly focusBoards: () => void;
}

export function BoardTree(p: BoardTreeProps) {
  const { tenant, tree, shown, ask, onAsk, onMarked, onShow, focusBoards } = p;
  const { routeId, uid } = useShellRoute();
  const { search } = useTimeContext();
  const navigate = useNavigate();
  const mayWrite = useCan('board.write');
  const model = useMemo(() => buildModel(tree, mayWrite), [tree, mayWrite]);
  const [view] = useState(() => new TreeView(safeStorage(), sessionStore()));
  const current = routeId === 'board' ? (uid ?? null) : null;
  const { inPage, phase } = useUnfold(shown, p.animate);

  // The full address (with the app's base) without a router subscription in each row.
  const base = useHref({ pathname: `/t/${tenant}/board/`, search: '' });
  const query = contextSearchString(search);
  const notice = model.private ? null : tt('notPrivate');
  const context = useMemo(
    () => ({ view, notice, mayWrite, href: (board: string) => `${base}${board}${query}` }),
    [view, notice, mayWrite, base, query],
  );

  const row = useCallback(
    (key: string): HTMLElement | null => document.getElementById(rowId(key)),
    [],
  );
  const show = useCallback(
    (key: string, block: ScrollLogicalPosition): void => {
      const item = row(key);
      const area = item?.closest('[data-tree-area]');
      if (view.node(key)?.kind === 'area' && item && area) {
        // Its row stays in view while its contents pass: the list goes back to where it begins.
        const above = area.getBoundingClientRect().top - item.getBoundingClientRect().top;
        if (above > 0) {
          area.scrollTop -= above;
          return;
        }
      }
      // The row, not its item: an open folder's item is as tall as all it holds.
      item?.firstElementChild?.scrollIntoView({ block });
    },
    [view, row],
  );
  /** To the middle of the list, with a whole row at its top. A row in view stays under the pointer. */
  const reveal = useCallback(
    (key: string): void => {
      const area = row(key)?.closest('[data-tree-area]');
      const line = row(key)?.firstElementChild;
      if (area && line && inView(area, line)) return;
      show(key, 'center');
      const height = row(key)?.firstElementChild?.clientHeight ?? 0;
      if (area !== null && area !== undefined && height > 0)
        area.scrollTop = Math.round(area.scrollTop / height) * height;
    },
    [row, show],
  );
  const focus = useCallback(
    (key: string): void => {
      view.setActive(key);
      row(key)?.focus({ preventScroll: true });
      show(key, 'nearest');
    },
    [view, row, show],
  );

  /** The row that has the focus and what is around it. */
  const held = useRef<readonly string[]>([]);
  /** What to focus once the row that `view` awaits is drawn. */
  const later = useRef<readonly string[]>([]);
  /** Focuses the first of `keys` that has a row, else Boards. */
  const focusFirst = useCallback(
    (keys: readonly string[], drawn = false): void => {
      // The first is the row itself, which may be under another folder now.
      const now = view.node(keys[0] ?? null);
      const all = [...(now === null ? [] : keysFrom(now)), ...keys].filter((k) => view.shows(k));
      if (!drawn && all[0] !== undefined && row(all[0]) === null) {
        // Personal opens with its first board, and draws it with the next render.
        later.current = keys;
        view.wait(all[0]);
        return;
      }
      const key = all.find((k) => row(k) !== null);
      if (key !== undefined) focus(key);
      else {
        // Out of the tree: no row has the focus to keep any more.
        held.current = [];
        focusBoards();
      }
    },
    [view, row, focus, focusBoards],
  );

  // The focus over a change. The tree is read again after the dialog has closed, so the row that
  // has the focus may go, or come back under another folder, and a new folder come, later.
  /** The dialog that is open; an answer to an earlier one moves no focus. */
  const asked = useRef<TreeAsk | null>(null);
  /** The folder just made, which takes the focus once it has a row. */
  const wanted = useRef<string | null>(null);
  /** Where the dialog left the focus: who has gone on from there keeps it. Undefined: still open. */
  const rest = useRef<Element | null | undefined>(undefined);
  useLayoutEffect(() => {
    asked.current = ask;
    if (ask !== null) rest.current = undefined;
  }, [ask]);
  // Taken away (another tenant, a collapsed menu), the tree takes its dialog along.
  useEffect(
    () => () => {
      onAsk(null);
    },
    [onAsk],
  );
  const focusMade = useCallback((): void => {
    const key = wanted.current;
    if (key === null || rest.current === undefined) return;
    if (!focusLost() && document.activeElement !== rest.current) wanted.current = null;
    else if (view.node(key) !== null) {
      wanted.current = null;
      focusFirst([key]);
    }
  }, [view, focusFirst]);

  useLayoutEffect(() => {
    view.settle(model, current, shown);
    focusMade();
    if (held.current.length === 0 || !focusLost()) return;
    focusFirst(held.current);
  }, [view, model, current, shown, focusMade, focusFirst]);
  // The folders that `settle` opened draw their rows with the next render, which this one is in.
  const due = useSyncExternalStore(view.subscribe, () => view.due);
  useLayoutEffect(() => {
    if (due === null || row(due) === null) return;
    view.scrolled();
    reveal(due);
  }, [view, due, model, shown, row, reveal]);

  const awaited = useSyncExternalStore(view.subscribe, () => view.awaited);
  useLayoutEffect(() => {
    if (awaited === null) return;
    view.wait(null);
    focusFirst(later.current, true);
  }, [view, awaited, focusFirst]);

  const marked = useSyncExternalStore(view.subscribe, () => view.marked !== null);
  useLayoutEffect(() => {
    onMarked(marked);
    return () => {
      onMarked(false);
    };
  }, [marked, onMarked]);

  const [note, setNote] = useState(() => (unsaid?.tenant === tenant ? unsaid.note : NO_NOTE));
  const here = useRef(false);
  /** The move that the open question would take back: it goes with the menu, unanswered. */
  const undoing = useRef<Moved | null>(null);
  useEffect(() => {
    here.current = true;
    unsaid = null;
    return () => {
      here.current = false;
      if (undoing.current !== null) unsaid = { tenant, note: unfinished(undoing.current) };
    };
  }, [tenant]);
  const tell = useCallback(
    (next: Note): void => {
      if (here.current) setNote(next);
      else unsaid = { tenant, note: next };
    },
    [tenant],
  );
  const say = useCallback(
    (text: string): void => {
      tell({ text });
    },
    [tell],
  );
  const endNote = useCallback((): void => {
    setNote(NO_NOTE);
  }, []);
  const askUndo = useCallback(
    (a: TreeAsk, moved: Moved): void => {
      // The server's question may come late: a dialog opened meanwhile stays, and a menu that was
      // collapsed offers the Undo again.
      if (here.current && asked.current === null) {
        undoing.current = moved;
        onAsk(a);
      } else tell(unfinished(moved));
    },
    [onAsk, tell],
  );
  const undo = useUndo(tenant, say, askUndo);
  /** The note stands over the end of the list, but not over the row with the focus: then over its start. */
  const placeNote = useCallback((): void => {
    const el = document.querySelector('[data-tree-note]');
    const line = document.activeElement?.closest('[data-tree-key]')?.firstElementChild;
    const list = line?.closest('[data-tree-area]');
    if (!el || !line || !list) return;
    const end = list.getBoundingClientRect().bottom - el.clientHeight - space[2];
    el.toggleAttribute('data-at-start', line.getBoundingClientRect().bottom > end);
  }, []);
  useLayoutEffect(placeNote, [note, placeNote]);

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
  const startHint = (node: RowNode | null): void => {
    if (node?.key === hintKey.current) return;
    endHint();
    if (node === null) return;
    // An area's name says all, but for what Personal isn't yet.
    const about = node.kind === 'area' ? (node.personal ? notice : null) : pathText(node);
    if (about === null) return;
    hintKey.current = node.key;
    hintTimer.current = window.setTimeout(() => {
      const el = row(node.key)?.firstElementChild;
      const name = document.getElementById(`${rowId(node.key)}-name`);
      if (el === null || el === undefined || name === null) return;
      // A short name at the top level already says it all.
      const top = node.kind !== 'area' && node.parent.kind === 'area';
      if (top && name.scrollWidth <= name.clientWidth) return;
      setHint({ text: about, el });
    }, HINT_MS);
  };

  const [menu, setMenu] = useState<MenuFor | null>(null);
  const openMenu = (node: RowNode, at: { x: number; y: number } | null): void => {
    endHint();
    preloadTreeDialogs();
    focus(node.key);
    const li = row(node.key);
    const more = li?.querySelector('[data-tree-more]');
    if (li === null || more === null || more === undefined) return;
    setMenu({ node, li, more, at });
  };

  const nodeAt = (target: EventTarget): RowNode | null => {
    const li = target instanceof Element ? target.closest<HTMLElement>('[data-tree-key]') : null;
    return view.node(li?.dataset['treeKey'] ?? null);
  };
  const setOpen = (nodes: readonly RowNode[], open: boolean): void => {
    // The row of an area that closes may stand over rows that go: first back to where it begins.
    for (const n of nodes) if (!open && n.kind === 'area') show(n.key, 'nearest');
    view.setOpen(
      nodes.filter((n) => n.kind !== 'board').map((n) => n.uid),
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
    const on = (what: string): boolean =>
      (e.target as Element).closest(`[data-tree-${what}]`) !== null;
    if (on('new')) {
      if (node.kind !== 'board') onAsk({ kind: 'newBoard', parent: node });
    } else if (!on('row')) return;
    else if (on('more')) openMenu(node, null);
    else if (on('about')) {
      const el = row(node.key)?.querySelector('[data-tree-about]');
      if (notice !== null && el) setHint({ text: notice, el });
    } else if (node.kind !== 'board') {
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

  const typed = useRef({ text: '', at: -TYPED_MS });
  /** The next row whose name starts with what was typed, after `from`, round the end. */
  const typeAhead = (letter: string, from: RowNode, rows: readonly RowNode[]): void => {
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
    // A space soon after a letter is part of the name that is typed.
    const typing = key === ' ' && performance.now() - typed.current.at < TYPED_MS;
    const enter = key === 'Enter' || (key === ' ' && !typing);
    // The button and the link inside a row keep their own keys.
    if (enter && e.target instanceof HTMLButtonElement) return;
    if (enter && key === 'Enter' && e.target instanceof HTMLAnchorElement) return;
    const newTab = e.ctrlKey || e.metaKey;
    if (e.altKey || (newTab && key !== 'Enter')) return;
    if ((key.length > 1 && key !== 'Shift') || enter || key === '*')
      typed.current = { text: '', at: -TYPED_MS };
    const rows = view.visible();
    const to = (n: RowNode | undefined): void => {
      if (n !== undefined) focus(n.key);
    };
    const i = rows.findIndex((n) => n.key === node.key);
    const open = node.kind !== 'board' && view.isOpen(node.uid);
    if (key === 'ArrowDown') to(rows[i + 1]);
    else if (key === 'ArrowUp') to(rows[i - 1]);
    else if (key === 'Home') to(rows[0]);
    else if (key === 'End') to(rows.at(-1));
    else if (key === 'ArrowRight') {
      if (node.kind !== 'board' && !open) setOpen([node], true);
      else if (node.kind !== 'board') to(node.items[0]);
    } else if (key === 'ArrowLeft') {
      if (open) setOpen([node], false);
      else if (node.kind !== 'area') to(node.parent);
    } else if (enter && node.kind !== 'board') setOpen([node], !open);
    else if (enter && newTab) window.open(context.href(node.uid), '_blank', 'noopener');
    else if (enter) openBoard(node.uid);
    else if (key === '*') setOpen(node.kind === 'area' ? model.areas : node.parent.items, true);
    else if (key === 'F2' && mayWrite && node.kind !== 'area') {
      onAsk(
        node.kind === 'folder' ? { kind: 'renameFolder', node } : { kind: 'renameBoard', node },
      );
    } else if (key === 'Delete' && mayWrite && node.kind !== 'area') {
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
    requestAnimationFrame(placeNote);
    view.setActive(node.key);
    held.current = keysFrom(node);
    if (e.target.matches(':focus-visible')) startHint(node);
  };

  const onBlur = (e: FocusEvent): void => {
    endHint();
    // Not as the window loses the focus: the row has it again when the window does. A row that is
    // taken out of the page sends none.
    if (document.activeElement !== e.target) held.current = [];
  };

  const refocus = useRef(0);
  const restored = useRef(0);
  useEffect(
    () => () => {
      cancelAnimationFrame(restored.current);
      window.clearTimeout(refocus.current);
    },
    [],
  );
  /** After a dialog: the focus goes back to its row, else the folder around it, else Boards. */
  const closeAsk = (): void => {
    const from = ask === null ? null : rowOf(ask);
    undoing.current = null;
    onAsk(null);
    const settle = (): void => {
      // A menu or dialog that is on its way out still holds the focus, and then gives it back.
      if (document.querySelector('[data-exiting]') !== null) {
        refocus.current = window.setTimeout(settle, EXIT_POLL_MS);
        return;
      }
      if (asked.current !== null) return;
      if (focusLost()) focusFirst(from === null ? [] : keysFrom(from));
      // On the way here someone may have gone out of the menu's boards.
      else if (document.activeElement?.closest('[data-boards]') === null) wanted.current = null;
      rest.current = document.activeElement;
      focusMade();
    };
    // After the dialog's own restore, which is in an animation frame.
    restored.current = requestAnimationFrame(() => {
      window.clearTimeout(refocus.current);
      refocus.current = window.setTimeout(settle, 0);
    });
  };

  const onUndo = (moved: Moved): void => {
    // Its button goes; the row that moves takes the focus along.
    if (document.activeElement?.closest('[data-tree-note]') !== null)
      focusFirst(keysFrom(view.node(moved.node.key) ?? moved.to));
    endNote();
    void undo(moved);
  };

  const personal = model.areas[1];
  const personalOpen = useSyncExternalStore(view.subscribe, () => view.isOpen(personal.uid));
  /** Personal's row while its own is below the rows in view: for the pointer only. */
  const standIn = (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      className={cx(styles['standIn'])}
      data-tree-pin=""
      data-open={personalOpen ? '' : undefined}
      onMouseDown={(e) => {
        // It is hidden from assistive technology, so it never takes the focus.
        e.preventDefault();
      }}
      onClick={(e) => {
        const about = (e.target as Element).closest('[data-pin-about]');
        if (about !== null && notice !== null) {
          setHint({ text: notice, el: about });
          return;
        }
        const item = row(personal.key);
        const area = item?.closest('[data-tree-area]');
        if (!item || !area) return;
        const by = item.getBoundingClientRect().top - area.getBoundingClientRect().top;
        area.scrollBy({ top: by, behavior: reducedMotion() ? 'auto' : 'smooth' });
      }}
    >
      <AreaGlyph personal />
      {personal.title}
      {notice !== null && (
        <span className={cx(styles['about'])} data-pin-about="">
          <Icon name="info" />
        </span>
      )}
      <Icon name="chevron-down" className={cx(styles['areaChevron'])} />
    </button>
  );

  return (
    <>
      {inPage && (
        <div className={cx(styles['unfold'])} data-phase={phase} id="board-tree">
          <div className={cx(styles['group'], styles['body'])}>
            <TreeScroller pinned={model.shown.includes(personal) ? standIn : null}>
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
                  onBlur={onBlur}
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
                  <TreeRows items={model.shown} way={null} />
                </div>
              </TreeContext>
              {tree.truncated && <p className={cx(styles['cut'])}>{tt('cut')}</p>}
            </TreeScroller>
          </div>
        </div>
      )}
      <TreeNote note={note} shown={inPage} onUndo={onUndo} onEnd={endNote} />
      {hint !== null && <AnchoredTooltip label={hint.text} anchor={hint.el} />}
      {menu !== null && (
        <TreeMenu
          menu={menu}
          tenant={tenant}
          href={context.href}
          mayWrite={mayWrite}
          onAsk={onAsk}
          onNote={say}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
      {ask !== null && (
        <LazyDialog
          loader={treeDialogsLoader}
          title={dialogTitle(ask)}
          size={
            ask.kind === 'import' ? 'sheet' : ask.kind === 'importReport' ? 'editor' : 'default'
          }
          failed={t('lazy.failed')}
          onClose={closeAsk}
          props={{
            ask,
            tenant,
            model,
            whole: !tree.truncated,
            onClose: closeAsk,
            onDone: (text, folder, undo) => {
              setNote(undo === undefined ? { text } : { text, undo });
              if (folder === undefined) return;
              // A new folder shows, and takes the focus, once the tree has it.
              if (asked.current === ask) wanted.current = `f:${folder.uid}`;
              const at = parentAt(model, folder.parent);
              view.setOpen(at === undefined ? [] : [...around(at), at].map((n) => n.uid), true);
              onShow();
            },
          }}
        />
      )}
    </>
  );
}
