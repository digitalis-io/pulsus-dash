/**
 * The folder tree as the menu draws it (#877): `GET /board-tree` nested, folders first, by name in
 * natural order ("web-2" before "web-10"), then uid, in the areas Shared and Personal (#879). Pure.
 */
import { PERSONAL_FOLDER, ROOT_FOLDER, type BoardRef, type BoardTree } from '../../api/types';
import { boardTreeMessages } from '../../i18n/messages.boardTree';

/** Levels of folders in an area, as the server. */
export const FOLDER_DEPTH_MAX = 5;

interface NodeBase {
  /** Unique in the tree: a folder and a board may share a uid. */
  readonly key: string;
  readonly uid: string;
  readonly title: string;
  /** 1 directly in an area. */
  readonly level: number;
  readonly parent: ParentNode;
}
export interface BoardNode extends NodeBase {
  readonly kind: 'board';
}
export interface FolderNode extends NodeBase {
  readonly kind: 'folder';
  readonly items: readonly TreeNode[];
}
export type TreeNode = FolderNode | BoardNode;
/** An area, Shared or Personal (#879): a top level, and a row of its own. */
export interface AreaNode {
  readonly kind: 'area';
  readonly personal: boolean;
  readonly key: string;
  readonly uid: string;
  readonly title: string;
  readonly level: 0;
  readonly items: readonly TreeNode[];
}
/** What holds boards and folders: a parent, and the target of a move. */
export type ParentNode = FolderNode | AreaNode;
/** What has a row. */
export type RowNode = TreeNode | AreaNode;

export interface TreeModel {
  /** Shared, which takes what has no parent, then Personal. */
  readonly areas: readonly [AreaNode, AreaNode];
  /** The areas in the menu: without write, an empty Personal is nothing to somebody (#60). */
  readonly shown: readonly AreaNode[];
  /** Personal boards are kept from other people: only then may a text say so. */
  readonly private: boolean;
  /** The server has said that they are not. */
  readonly open: boolean;
  readonly folders: ReadonlyMap<string, FolderNode>;
  readonly boards: ReadonlyMap<string, BoardNode>;
}

const collator = new Intl.Collator('en-GB', { numeric: true, sensitivity: 'base' });

export function byName(
  a: { readonly title: string; readonly uid: string },
  b: { readonly title: string; readonly uid: string },
): number {
  return collator.compare(a.title, b.title) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0);
}

function grouped<T>(all: readonly T[], keyOf: (x: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of all) {
    const list = out.get(keyOf(x));
    if (list === undefined) out.set(keyOf(x), [x]);
    else list.push(x);
  }
  return out;
}

function areaNode(personal: boolean, items: readonly TreeNode[]): AreaNode {
  const uid = personal ? PERSONAL_FOLDER : ROOT_FOLDER;
  const title = boardTreeMessages[personal ? 'personal' : 'shared'];
  return { kind: 'area', personal, key: `a:${uid}`, uid, title, level: 0, items };
}

export const EMPTY_MODEL: TreeModel = {
  areas: [areaNode(false, []), areaNode(true, [])],
  shown: [areaNode(false, []), areaNode(true, [])],
  private: false,
  open: false,
  folders: new Map(),
  boards: new Map(),
};

export function buildModel(tree: BoardTree, mayWrite = true): TreeModel {
  const known = new Map(tree.folders.map((f) => [f.uid, f]));
  const isArea = (uid: string): boolean => uid === ROOT_FOLDER || uid === PERSONAL_FOLDER;
  /** The parent, or Shared's top level where it is missing or the folders form a ring. */
  const parentOf = (uid: string, parent: string): string => {
    const seen = new Set([uid]);
    for (let at = parent; !isArea(at); at = known.get(at)?.parent ?? ROOT_FOLDER) {
      if (!known.has(at) || seen.has(at)) return ROOT_FOLDER;
      seen.add(at);
    }
    return parent;
  };
  const folders = grouped(tree.folders, (f) => parentOf(f.uid, f.parent));
  const boards = grouped(tree.boards, (b) =>
    isArea(b.folder) || known.has(b.folder) ? b.folder : ROOT_FOLDER,
  );
  const folderByUid = new Map<string, FolderNode>();
  const boardByUid = new Map<string, BoardNode>();
  const itemsOf = (uid: string, parent: ParentNode): TreeNode[] => {
    const level = parent.level + 1;
    return [
      ...(folders.get(uid) ?? []).sort(byName).map((f): FolderNode => {
        const items: TreeNode[] = [];
        const { title } = f;
        const node: FolderNode = {
          kind: 'folder',
          key: `f:${f.uid}`,
          uid: f.uid,
          title,
          level,
          parent,
          items,
        };
        folderByUid.set(f.uid, node);
        items.push(...itemsOf(f.uid, node));
        return node;
      }),
      ...(boards.get(uid) ?? []).sort(byName).map(({ uid: id, title }): BoardNode => {
        const node: BoardNode = { kind: 'board', key: `b:${id}`, uid: id, title, level, parent };
        boardByUid.set(id, node);
        return node;
      }),
    ];
  };
  const areaOfUid = (personal: boolean): AreaNode => {
    const items: TreeNode[] = [];
    const area = areaNode(personal, items);
    items.push(...itemsOf(area.uid, area));
    return area;
  };
  const areas = [areaOfUid(false), areaOfUid(true)] as const;
  return {
    areas,
    shown: areas.filter((a) => mayWrite || !a.personal || a.items.length > 0),
    private: tree.private === true,
    open: tree.private !== true,
    folders: folderByUid,
    boards: boardByUid,
  };
}

/** The area a row is in; an area is in itself. */
export function areaOf(node: RowNode): AreaNode {
  let at = node;
  while (at.kind !== 'area') at = at.parent;
  return at;
}

/** The folders around a node, the top one first. */
export function ancestors(node: RowNode): FolderNode[] {
  const out: FolderNode[] = [];
  if (node.kind === 'area') return out;
  for (let f = node.parent; f.kind === 'folder'; f = f.parent) out.unshift(f);
  return out;
}

/** What is around a row: its area, then the folders, the top one first. */
export function around(node: RowNode): ParentNode[] {
  return node.kind === 'area' ? [] : [areaOf(node), ...ancestors(node)];
}

/** "Infrastructure / Kafka / Consumer lag"; in Personal, "Personal / Drafts / Lag". */
export function pathText(node: RowNode): string {
  const from = around(node).filter((n) => n.kind === 'folder' || n.personal);
  return [...from, node].map((n) => n.title).join(' / ');
}

/** The rows a list shows, in order, with the folders in `open` unfolded. */
export function visibleNodes(
  items: readonly TreeNode[],
  isOpen: (folder: string) => boolean,
): TreeNode[] {
  return items.flatMap((n) =>
    n.kind === 'folder' && isOpen(n.uid) ? [n, ...visibleNodes(n.items, isOpen)] : [n],
  );
}

/** The rows of the whole tree: each area's, and its contents while it is open. */
export function visibleRows(
  areas: readonly AreaNode[],
  isOpen: (uid: string) => boolean,
): RowNode[] {
  return areas.flatMap((a) => (isOpen(a.uid) ? [a, ...visibleNodes(a.items, isOpen)] : [a]));
}

/** What a new board or folder can go into, by its path: each area, then its folders. */
export function folderOptions(areas: readonly AreaNode[]): { id: string; label: string }[] {
  return areas.flatMap((a) =>
    [a, ...allFolders(a.items)].map((n) => ({ id: n.uid, label: pathText(n) })),
  );
}

/** Every folder, each before the folders in it. */
export function allFolders(items: readonly TreeNode[]): FolderNode[] {
  return items.flatMap((n) => (n.kind === 'folder' ? [n, ...allFolders(n.items)] : []));
}

/** The boards in a folder and in the folders in it. */
export const boardsIn = (f: FolderNode): number =>
  f.items.reduce((n, x) => n + (x.kind === 'folder' ? boardsIn(x) : 1), 0);

/** Levels of `f` and the folders in it: 1 without any. */
function height(f: FolderNode): number {
  return 1 + Math.max(0, ...f.items.map((n) => (n.kind === 'folder' ? height(n) : 0)));
}

/** Why something can't move to a folder; null: it can. */
export type MoveBlock = 'here' | 'itself' | 'inside' | 'tooDeep' | 'nameTaken';

/** The server decides; this only spares a refused try. */
export function moveBlock(node: TreeNode, target: ParentNode): MoveBlock | null {
  if (node.kind === 'folder') {
    if (target.key === node.key) return 'itself';
    if (ancestors(target).some((f) => f.key === node.key)) return 'inside';
  }
  if (target.key === node.parent.key) return 'here';
  if (node.kind === 'board') return null;
  if (target.level + height(node) > FOLDER_DEPTH_MAX) return 'tooDeep';
  const title = node.title.toLowerCase();
  const taken = target.items.some((n) => n.kind === 'folder' && n.title.toLowerCase() === title);
  return taken ? 'nameTaken' : null;
}

/** The folder or area `uid`. */
export const parentAt = (model: TreeModel, uid: string): ParentNode | undefined =>
  model.areas.find((a) => a.uid === uid) ?? model.folders.get(uid);

/** A row as `model` has it; undefined: it doesn't. */
export const nodeIn = (model: TreeModel, node: TreeNode): TreeNode | undefined =>
  (node.kind === 'board' ? model.boards : model.folders).get(node.uid);

/** Around a board that the tree doesn't list, as it was cut: its area, in no folder that is known. */
const LOST = 'a:?';

/** A board as the tree has it, else in its area alone. */
export function boardNode(model: TreeModel, { uid, title, personal }: BoardRef): BoardNode {
  const area = model.areas[personal === true ? 1 : 0];
  return (
    model.boards.get(uid) ?? {
      kind: 'board',
      key: `b:${uid}`,
      uid,
      title,
      level: 1,
      parent: { ...area, key: LOST },
    }
  );
}
/** It is known where the board is. */
export const isPlaced = (node: TreeNode): boolean => node.parent.key !== LOST;

/** "Shared / Infrastructure / Kafka": a place with its area. */
export const placeText = (at: ParentNode): string =>
  [...around(at), at].map((n) => n.title).join(' / ');

/** What was chosen to hold something new, as it was then. */
export interface Chosen {
  readonly uid: string;
  readonly title: string;
  readonly area: string;
}
export const chosen = (n: ParentNode): Chosen => ({
  uid: n.uid,
  title: n.title,
  area: areaOf(n).uid,
});
/** The folder is still there, in the area it was chosen in: nothing goes to the other by itself. */
export function stands(model: TreeModel, { uid, area }: Chosen): boolean {
  const at = parentAt(model, uid);
  return at !== undefined && areaOf(at).uid === area;
}
