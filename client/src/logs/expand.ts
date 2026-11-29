/**
 * The pager's open rows (T26-007, #369): which rows show their tree, and in each the open
 * containers (JSON Pointers; the root `''` is always open) and the children shown per container.
 * One state per pager, shared by the unfiltered and the filtered list. At most `EXPAND_MAX` rows
 * are open: opening another closes the least recently opened. A row that leaves the held range
 * drops its state (`retain`), so re-fetched it shows closed.
 */
import { EXPAND_MAX, TREE_PAGE } from './structured';

export interface RowOpen {
  readonly open: ReadonlySet<string>;
  readonly shown: ReadonlyMap<string, number>;
}

const ROOT_ONLY: ReadonlySet<string> = Object.freeze(new Set(['']));
const NONE_SHOWN: ReadonlyMap<string, number> = Object.freeze(new Map<string, number>());

type Listener = (changed: readonly number[]) => void;

export class ExpandState {
  /** Ordinal → state, in the order the rows were opened. */
  private readonly rows = new Map<number, RowOpen>();
  private readonly listeners = new Set<Listener>();
  private v = 0;
  /** The row opened last, and when (`performance.now()`). */
  private opened: { readonly ord: number; readonly at: number } | null = null;

  get version(): number {
    return this.v;
  }

  get openCount(): number {
    return this.rows.size;
  }

  /** For `useSyncExternalStore`. */
  readonly getVersion = (): number => this.v;

  /** `fn` gets the ordinals whose open state or tree changed. */
  readonly subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  rowOf(ord: number): RowOpen | undefined {
    return this.rows.get(ord);
  }

  isOpen(ord: number): boolean {
    return this.rows.has(ord);
  }

  /** Opens (root open, children closed) or closes the row at `ord`. */
  setRow(ord: number, open: boolean): void {
    if (open === this.rows.has(ord)) return;
    if (!open) {
      this.rows.delete(ord);
      this.emit([ord]);
      return;
    }
    const changed = [ord];
    this.rows.set(ord, { open: ROOT_ONLY, shown: NONE_SHOWN });
    this.opened = { ord, at: performance.now() };
    while (this.rows.size > EXPAND_MAX) {
      const oldest = this.rows.keys().next();
      if (oldest.done === true) break;
      this.rows.delete(oldest.value);
      changed.push(oldest.value);
    }
    this.emit(changed);
  }

  /** True when `ord` is the row opened last, at most `ms` ago (its tree fades in). */
  openedWithin(ord: number, ms: number): boolean {
    const o = this.opened;
    return o !== null && o.ord === ord && this.rows.has(ord) && performance.now() - o.at <= ms;
  }

  /** Opens or closes the container at `path` of an open row. */
  toggleNode(ord: number, path: string, open?: boolean): void {
    const r = this.rows.get(ord);
    if (r === undefined || path === '') return;
    const want = open ?? !r.open.has(path);
    if (want === r.open.has(path)) return;
    const next = new Set(r.open);
    if (want) next.add(path);
    else next.delete(path);
    this.rows.set(ord, { open: next, shown: r.shown });
    this.emit([ord]);
  }

  /** Lists the next `TREE_PAGE` children of the container at `path` of an open row. */
  showMore(ord: number, path: string): void {
    const r = this.rows.get(ord);
    if (r === undefined) return;
    const shown = new Map(r.shown);
    shown.set(path, (shown.get(path) ?? TREE_PAGE) + TREE_PAGE);
    this.rows.set(ord, { open: r.open, shown });
    this.emit([ord]);
  }

  /** Drops the state of every row outside the held range `[from, to)`. */
  retain(from: number, to: number): void {
    const dropped: number[] = [];
    for (const ord of this.rows.keys()) if (ord < from || ord >= to) dropped.push(ord);
    if (dropped.length === 0) return;
    for (const ord of dropped) this.rows.delete(ord);
    this.emit(dropped);
  }

  private emit(changed: readonly number[]): void {
    this.v += 1;
    for (const fn of this.listeners) fn(changed);
  }
}

const states = new WeakMap<object, ExpandState>();

/** The open rows of `pager`, made on first use and dropped with the pager. */
export function expandOf(pager: object): ExpandState {
  let s = states.get(pager);
  if (s === undefined) {
    s = new ExpandState();
    states.set(pager, s);
  }
  return s;
}
