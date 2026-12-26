/**
 * The open folders, the marked row and the tab stop of the board tree (#877, plan §4.5), outside
 * React, so that a change renders only the rows it touches.
 *
 * Folders the user opened are kept in `localStorage` (`boardsNavState.ts`). Those opened to show the
 * current board are kept in `sessionStorage` with that board: a reload shows the same tree, and they
 * don't pile up between visits. Closing a folder forgets it in both.
 */
import { readTreeMemory, writeTreeMemory } from '../boardsNavState';
import { ancestors, EMPTY_MODEL, visibleNodes, type TreeModel, type TreeNode } from './model';

export const TREE_VIEW_KEY = 'pulsus-dash.boardTree.view';

/** The board whose folders were last opened to show it, and those folders. */
function readView(storage: Storage | null): { at: string | null; revealed: string[] } {
  try {
    const v = JSON.parse(storage?.getItem(TREE_VIEW_KEY) ?? 'null') as {
      at?: unknown;
      revealed?: unknown;
    } | null;
    const list: unknown[] = Array.isArray(v?.revealed) ? v.revealed : [];
    return {
      at: typeof v?.at === 'string' ? v.at : null,
      revealed: list.filter((x) => typeof x === 'string'),
    };
  } catch {
    return { at: null, revealed: [] };
  }
}

export class TreeView {
  private model = EMPTY_MODEL;
  private current: string | null = null;
  private shown = false;
  private readonly opened: Set<string>;
  private readonly revealed: Set<string>;
  private at: string | null;
  private readonly listeners = new Set<() => void>();
  private stop: string | null = null;
  /** The folder's child on the way to the marked board, by folder key. */
  private way = new Map<string, string>();

  /** The current board's row, when Boards and every folder around it are open. */
  marked: string | null = null;
  /** The closed folder that hides the current board. */
  soft: string | null = null;
  /** The last change was the user's: folders unfold with motion. */
  animate = false;

  constructor(
    private readonly local: Storage | null,
    private readonly session: Storage | null,
  ) {
    this.opened = new Set(readTreeMemory(local).folders);
    const v = readView(session);
    this.at = v.at;
    this.revealed = new Set(v.revealed);
  }

  readonly subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => {
      this.listeners.delete(changed);
    };
  };

  readonly isOpen = (folder: string): boolean =>
    this.opened.has(folder) || this.revealed.has(folder);

  /** The key of the one row in the tab order. */
  get active(): string | null {
    return this.stop;
  }

  wayFrom(folderKey: string): string | null {
    return this.way.get(folderKey) ?? null;
  }

  visible(): TreeNode[] {
    return this.model.areas.flatMap((a) => visibleNodes(a.items, this.isOpen));
  }

  /** The row is there: every folder around it is open. */
  shows(key: string): boolean {
    const node = this.node(key);
    return node !== null && ancestors(node).every((f) => this.isOpen(f.uid));
  }

  node(key: string | null): TreeNode | null {
    if (key === null) return null;
    const uid = key.slice(2);
    const from = key.startsWith('f:') ? this.model.folders : this.model.boards;
    return from.get(uid) ?? null;
  }

  /**
   * Takes the tree as read, the board on the page (null: none) and whether Boards is open. Going to
   * another board opens its folders, once, as soon as Boards is open and its row exists; the answer
   * is then the row to scroll to, else null.
   */
  settle(model: TreeModel, current: string | null, shown: boolean): string | null {
    this.model = model;
    this.current = current;
    this.shown = shown;
    this.animate = false;
    for (const set of [this.opened, this.revealed])
      for (const uid of set) if (!model.folders.has(uid)) set.delete(uid);
    let to: string | null = null;
    const board = current === null ? undefined : model.boards.get(current);
    if (shown && board !== undefined && this.at !== current) {
      this.at = current;
      for (const f of ancestors(board)) if (!this.isOpen(f.uid)) this.revealed.add(f.uid);
      this.stop = board.key;
      to = board.key;
    }
    this.changed();
    return to;
  }

  setOpen(folders: readonly string[], open: boolean): void {
    this.animate = true;
    for (const uid of folders) {
      if (open) this.opened.add(uid);
      else {
        this.opened.delete(uid);
        this.revealed.delete(uid);
      }
    }
    this.changed();
  }

  setActive(key: string): void {
    if (this.stop === key) return;
    this.stop = key;
    this.emit();
  }

  private changed(): void {
    this.mark();
    this.keepStop();
    writeTreeMemory(this.local, { folders: [...this.opened], rows: this.visible().length });
    try {
      this.session?.setItem(
        TREE_VIEW_KEY,
        JSON.stringify({ at: this.at, revealed: [...this.revealed] }),
      );
    } catch {
      // Storage unavailable: the state lives for this page only.
    }
    this.emit();
  }

  private mark(): void {
    const board =
      this.current === null || !this.shown ? undefined : this.model.boards.get(this.current);
    const around = board === undefined ? [] : ancestors(board);
    const closed = around.find((f) => !this.isOpen(f.uid));
    this.soft = closed?.key ?? null;
    this.marked = board !== undefined && closed === undefined ? board.key : null;
    this.way = new Map(
      this.marked === null || board === undefined
        ? []
        : around.map((f, i) => [f.key, (around[i + 1] ?? board).key]),
    );
  }

  /** The tab stop stays on a row that shows: the same one, else the folder that hides it. */
  private keepStop(): void {
    const node = this.node(this.stop);
    if (node === null) {
      this.stop = this.marked ?? this.soft ?? this.visible()[0]?.key ?? null;
      return;
    }
    this.stop = (ancestors(node).find((f) => !this.isOpen(f.uid)) ?? node).key;
  }

  private emit(): void {
    for (const changed of this.listeners) changed();
  }
}
