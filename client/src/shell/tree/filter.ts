/**
 * The filter of the board tree (#877, plan §4.6). Any part of a name matches, whatever its case and
 * accents. The matches stay in their folders, which are open: so each shows where it is. A folder that
 * matches with no match in it stays closed, and holds all it has. The tree's own open folders are not
 * touched: the matches have a `TreeView` of their own. Pure, but for the field's state.
 */
import { ancestors, type AreaNode, type BoardNode, type TreeModel, type TreeNode } from './model';

/** So many matches of an area are drawn at once: a letter that is in every name must not hold up the typing. */
export const FOUND_MAX = 100;

const plain = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
};
const foldChar = (c: string): string => c.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Without case and accents. */
export const fold = (s: string): string =>
  plain(s) ? s.toLowerCase() : Array.from(s, foldChar).join('');

/** Where `query` (folded) is in `title`: from and to, with the accents that follow. */
export function matchIn(title: string, query: string): readonly [number, number] | null {
  const at = query === '' ? -1 : fold(title).indexOf(query);
  if (at < 0) return null;
  if (plain(title)) return [at, at + query.length];
  /** Of each folded character, where its own begins and ends. */
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const c of title) {
    const f = foldChar(c);
    if (f === '' && to.length > 0) to[to.length - 1] = i + c.length;
    for (let k = 0; k < f.length; k++) {
      from.push(i);
      to.push(i + c.length);
    }
    i += c.length;
  }
  return [from[at] ?? 0, to[at + query.length - 1] ?? title.length];
}

export interface Found {
  /** The matches in their folders. `folders` and `boards` still have every one. */
  readonly model: TreeModel;
  /** The folders with matches in them. */
  readonly open: readonly string[];
  /** All matches, drawn or not. */
  readonly count: number;
  /** Some are not drawn. */
  readonly more: boolean;
  /** The first match's row. */
  readonly first: string | null;
  /** The board is a match, or in a folder that is there with all it holds. */
  readonly holds: (board: BoardNode) => boolean;
}

/** A model's names, folded once. */
const folded = new WeakMap<TreeNode, string>();
function nameOf(n: TreeNode): string {
  const known = folded.get(n);
  if (known !== undefined) return known;
  const name = fold(n.title);
  folded.set(n, name);
  return name;
}

export function findIn(model: TreeModel, query: string): Found {
  const open: string[] = [];
  const kept = new Set<string>();
  let count = 0;
  let more = false;
  let first: string | null = null;
  let left = 0;
  /** Counts a match; whether it is drawn. */
  const take = (n: TreeNode): boolean => {
    if (!nameOf(n).includes(query)) return false;
    count += 1;
    if (left === 0) {
      more = true;
      return false;
    }
    left -= 1;
    first ??= n.key;
    return true;
  };
  const walk = (items: readonly TreeNode[]): TreeNode[] =>
    items.flatMap((n): TreeNode[] => {
      const hit = take(n);
      const inner = n.kind === 'folder' ? walk(n.items) : [];
      if (n.kind === 'folder' && inner.length > 0) {
        open.push(n.uid);
        return [{ ...n, items: inner }];
      }
      if (hit) kept.add(n.key);
      return hit ? [n] : [];
    });
  const area = (a: AreaNode): AreaNode => {
    left = FOUND_MAX;
    return { ...a, items: walk(a.items) };
  };
  const [shared, personal] = model.areas;
  const areas = [area(shared), area(personal)] as const;
  return {
    model: {
      ...model,
      areas,
      shown: areas.filter((a) => model.shown.some((s) => s.uid === a.uid)),
    },
    open,
    count,
    more,
    first,
    holds: (b) => kept.has(b.key) || ancestors(b).some((f) => kept.has(f.key)),
  };
}

let text: string | null = null;
const listeners = new Set<() => void>();
/** What is typed in the menu's filter field; null: the field is closed. */
export const treeFilter = {
  get: (): string | null => text,
  set: (next: string | null): void => {
    text = next;
    for (const changed of listeners) changed();
  },
  subscribe: (changed: () => void): (() => void) => {
    listeners.add(changed);
    return () => {
      listeners.delete(changed);
    };
  },
};
