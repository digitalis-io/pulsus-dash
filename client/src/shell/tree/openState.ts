/**
 * The open folders, the marked row and the tab stop of the board tree (#877, plan §4.5), outside
 * React, so that a change renders only the rows it touches.
 *
 * Folders the user opened are kept in `localStorage` (`boardsNavState.ts`). Those opened to show the
 * current board are kept in `sessionStorage` with that board: a reload shows the same tree, and they
 * don't pile up between visits. Closing a folder forgets it in both.
 *
 * The areas (#879) open and close as folders do, by their uids `root` and `personal`. Shared is open by
 * default, Personal once it holds something; only what differs from that is kept.
 *
 * The matches of the filter (`filter.ts`) have a view of their own, `TreeView.found`: it keeps nothing.
 */
import { readTreeMemory, writeTreeMemory } from '../boardsNavState';
import {
  around,
  EMPTY_MODEL,
  visibleRows,
  type AreaNode,
  type RowNode,
  type TreeModel,
} from './model';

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

/**
 * What a drag shows on a row: it is dragged, its move waits for the server, it can't take what is
 * dragged, or it would take it now.
 */
export type RowFlag = 'drag' | 'wait' | 'bar' | 'drop';

export class TreeView {
  private model = EMPTY_MODEL;
  private current: string | null = null;
  private shown = false;
  private readonly opened: Set<string>;
  private readonly revealed: Set<string>;
  /** Open or closed, by the area's key, where it isn't as by default. */
  private readonly areas: Map<string, boolean>;
  private at: string | null;
  private readonly listeners = new Set<() => void>();
  private readonly rowListeners = new Map<string, Set<() => void>>();
  /** What each row showed at the last change; a row that shows nothing special isn't in it. */
  private told: ReadonlyMap<string, string>;
  private stop: string | null = null;
  /** The folder's child on the way to the marked board, by folder key. */
  private way = new Map<string, string>();

  /** The current board's row, when Boards and every folder around it are open. */
  marked: string | null = null;
  /** The closed folder or area that hides the current board. */
  soft: string | null = null;
  /** The current board's row, until it is in the page and scrolled to. */
  due: string | null = null;
  /** The row that is to have the focus, until it is in the page. */
  awaited: string | null = null;
  /** The last change was the user's: folders unfold with motion. */
  animate = false;
  private readonly flags = new Map<RowFlag, ReadonlySet<string>>();
  /** The filter's matches: both areas are open, and no board is revealed. */
  private matches = false;

  constructor(
    private readonly local: Storage | null,
    private readonly session: Storage | null,
  ) {
    const memory = readTreeMemory(local);
    this.opened = new Set(memory.folders);
    this.areas = new Map(Object.entries(memory.areas));
    const v = readView(session);
    this.at = v.at;
    this.revealed = new Set(v.revealed);
    this.told = this.states();
  }

  /** The view of the filter's matches, with the folders around them open. */
  static found(model: TreeModel, open: readonly string[]): TreeView {
    const view = new TreeView(null, null);
    view.matches = true;
    view.find(model, open);
    view.settle(model, null, true);
    return view;
  }

  private readonly around = new Set<string>();
  /** Takes the folders around the matches: each opens once, so what the user closed stays closed. */
  find(model: TreeModel, open: readonly string[]): void {
    this.model = model;
    for (const uid of open) if (!this.around.has(uid)) this.opened.add(uid);
    for (const uid of open) this.around.add(uid);
  }

  /** Every change. A row uses `subscribeRow`. */
  readonly subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => {
      this.listeners.delete(changed);
    };
  };

  /** Only the changes of the row `key`: a tree may have a thousand rows, and a change touches few. */
  subscribeRow(key: string, changed: () => void): () => void {
    const own = this.rowListeners.get(key) ?? new Set();
    this.rowListeners.set(key, own.add(changed));
    return () => {
      own.delete(changed);
      if (own.size === 0 && this.rowListeners.get(key) === own) this.rowListeners.delete(key);
    };
  }

  /** Differs whenever the row `key` has to be drawn again. */
  rowState(key: string): string {
    return this.told.get(key) ?? '';
  }

  /** A folder or an area, by its uid. */
  readonly isOpen = (uid: string): boolean => {
    if (this.opened.has(uid) || this.revealed.has(uid)) return true;
    const area = this.area(uid);
    return area !== undefined && (this.areas.get(area.key) ?? this.byDefault(area));
  };

  /** Shared is open, Personal once it holds something. */
  private byDefault(area: AreaNode): boolean {
    return this.matches || !area.personal || area.items.length > 0;
  }

  has(flag: RowFlag, key: string): boolean {
    return this.flags.get(flag)?.has(key) === true;
  }

  /** The rows that have each flag from now on; a flag that is not named keeps its rows. */
  flag(next: Partial<Record<RowFlag, readonly string[]>>): void {
    for (const [flag, keys] of Object.entries(next)) this.flags.set(flag as RowFlag, new Set(keys));
    this.emit();
  }

  private area(uid: string): AreaNode | undefined {
    return this.model.areas.find((a) => a.uid === uid);
  }

  /** The key of the one row in the tab order. */
  get active(): string | null {
    return this.stop;
  }

  wayFrom(folderKey: string): string | null {
    return this.way.get(folderKey) ?? null;
  }

  visible(): RowNode[] {
    return visibleRows(this.model.shown, this.isOpen);
  }

  /** The row is there: everything around it is open. */
  shows(key: string): boolean {
    const node = this.node(key);
    return node !== null && around(node).every((f) => this.isOpen(f.uid));
  }

  node(key: string | null): RowNode | null {
    if (key === null) return null;
    const uid = key.slice(2);
    if (key.startsWith('a:')) return this.area(uid) ?? null;
    const from = key.startsWith('f:') ? this.model.folders : this.model.boards;
    return from.get(uid) ?? null;
  }

  /**
   * Takes the tree as read, the board on the page (null: none) and whether Boards is open. Going to
   * another board opens its folders, once, as soon as Boards is open and its row exists; the row to
   * scroll to is then `due`.
   */
  settle(model: TreeModel, current: string | null, shown: boolean): void {
    this.model = model;
    this.current = current;
    this.shown = shown;
    this.animate = false;
    for (const set of [this.opened, this.revealed])
      for (const uid of set)
        if (!model.folders.has(uid) && this.area(uid) === undefined) set.delete(uid);
    const board = current === null ? undefined : model.boards.get(current);
    if (!this.matches && shown && board !== undefined && this.at !== current) {
      this.at = current;
      for (const f of around(board)) if (!this.isOpen(f.uid)) this.revealed.add(f.uid);
      this.stop = board.key;
      this.due = board.key;
    } else if (this.due !== board?.key) this.due = null;
    this.changed();
  }

  /** The row that was due has been scrolled to. */
  scrolled(): void {
    this.due = null;
    this.emit();
  }

  /** The row `key` is not drawn yet, as its area has only just opened; null: no row is awaited. */
  wait(key: string | null): void {
    this.awaited = key;
    this.emit();
  }

  setOpen(folders: readonly string[], open: boolean): void {
    this.animate = true;
    for (const uid of folders) {
      if (!open) this.revealed.delete(uid);
      const area = this.area(uid);
      if (area !== undefined) {
        // As by default is not kept: Personal, closed while it is empty, opens with its first board.
        if (open === this.byDefault(area)) this.areas.delete(area.key);
        else this.areas.set(area.key, open);
      } else if (open) this.opened.add(uid);
      else this.opened.delete(uid);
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
    const empty = this.model.shown.filter((a) => a.items.length === 0 && this.isOpen(a.uid));
    writeTreeMemory(this.local, {
      folders: [...this.opened],
      areas: Object.fromEntries(this.areas),
      // An open area without boards has a line that says so.
      rows: this.visible().length + empty.length,
    });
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
    const holders = board === undefined ? [] : around(board);
    const closed = holders.find((f) => !this.isOpen(f.uid));
    this.soft = closed?.key ?? null;
    this.marked = board !== undefined && closed === undefined ? board.key : null;
    this.way = new Map(
      this.marked === null || board === undefined
        ? []
        : // An area has no guide.
          holders.slice(1).map((f, i) => [f.key, (holders[i + 2] ?? board).key]),
    );
  }

  /** The tab stop stays on a row that shows: the same one, else what hides it. */
  private keepStop(): void {
    const node = this.node(this.stop);
    if (node === null) {
      this.stop = this.marked ?? this.soft ?? this.visible()[0]?.key ?? null;
      return;
    }
    this.stop = (around(node).find((f) => !this.isOpen(f.uid)) ?? node).key;
  }

  private states(): Map<string, string> {
    const states = new Map<string, string>();
    const add = (key: string | null, what: string): void => {
      if (key !== null) states.set(key, `${states.get(key) ?? ''}${what} `);
    };
    for (const uid of new Set([...this.opened, ...this.revealed]))
      if (this.area(uid) === undefined) add(`f:${uid}`, 'open');
    for (const a of this.model.shown) if (this.isOpen(a.uid)) add(a.key, 'open');
    for (const [key, to] of this.way) add(key, to);
    add(this.stop, 'stop');
    add(this.marked, 'marked');
    add(this.soft, 'soft');
    for (const [flag, keys] of this.flags) for (const key of keys) add(key, flag);
    return states;
  }

  private emit(): void {
    const before = this.told;
    this.told = this.states();
    for (const key of new Set([...before.keys(), ...this.told.keys()]))
      if (before.get(key) !== this.told.get(key))
        for (const changed of this.rowListeners.get(key) ?? []) changed();
    for (const changed of this.listeners) changed();
  }
}
