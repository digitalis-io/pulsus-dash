/**
 * The folder tree as the menu draws it (#877): `GET /board-tree` nested, folders first, by name in
 * natural order ("web-2" before "web-10"), then uid. Pure.
 */
import { ROOT_FOLDER, type BoardTree } from '../../api/types';
import { boardTreeMessages } from '../../i18n/messages.boardTree';

/** Levels of folders under Boards, as the server. */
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
/** A top level: what is directly under Boards. Not a row. */
export interface AreaNode {
  readonly kind: 'area';
  readonly key: string;
  readonly uid: string;
  readonly title: string;
  readonly level: 0;
  readonly items: readonly TreeNode[];
}
/** What holds boards and folders: a parent, and the target of a move. */
export type ParentNode = FolderNode | AreaNode;

export interface TreeModel {
  /** At least one; the first takes what has no parent. */
  readonly areas: readonly [AreaNode, ...AreaNode[]];
  readonly folders: ReadonlyMap<string, FolderNode>;
  readonly boards: ReadonlyMap<string, BoardNode>;
}

const collator = new Intl.Collator('en-GB', { numeric: true, sensitivity: 'base' });

function byName(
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

function rootArea(items: readonly TreeNode[]): AreaNode {
  return {
    kind: 'area',
    key: `a:${ROOT_FOLDER}`,
    uid: ROOT_FOLDER,
    title: boardTreeMessages.top,
    level: 0,
    items,
  };
}

export const EMPTY_MODEL: TreeModel = {
  areas: [rootArea([])],
  folders: new Map(),
  boards: new Map(),
};

export function buildModel(tree: BoardTree): TreeModel {
  const known = new Map(tree.folders.map((f) => [f.uid, f]));
  /** The parent, or the top level where it is missing or the folders form a ring. */
  const parentOf = (uid: string, parent: string): string => {
    const seen = new Set([uid]);
    for (let at = parent; at !== ROOT_FOLDER; at = known.get(at)?.parent ?? ROOT_FOLDER) {
      if (!known.has(at) || seen.has(at)) return ROOT_FOLDER;
      seen.add(at);
    }
    return parent;
  };
  const folders = grouped(tree.folders, (f) => parentOf(f.uid, f.parent));
  const boards = grouped(tree.boards, (b) => (known.has(b.folder) ? b.folder : ROOT_FOLDER));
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
  const top: TreeNode[] = [];
  const area = rootArea(top);
  top.push(...itemsOf(area.uid, area));
  return { areas: [area], folders: folderByUid, boards: boardByUid };
}

/** The folders around a node, the top one first. */
export function ancestors(node: TreeNode | AreaNode): FolderNode[] {
  const out: FolderNode[] = [];
  if (node.kind === 'area') return out;
  for (let f = node.parent; f.kind === 'folder'; f = f.parent) out.unshift(f);
  return out;
}

/** "Infrastructure / Kafka / Consumer lag". */
export function pathText(node: TreeNode): string {
  return [...ancestors(node), node].map((n) => n.title).join(' / ');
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

/** Every folder, each before the folders in it. */
export function allFolders(items: readonly TreeNode[]): FolderNode[] {
  return items.flatMap((n) => (n.kind === 'folder' ? [n, ...allFolders(n.items)] : []));
}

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
