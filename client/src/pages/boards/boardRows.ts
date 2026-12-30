/**
 * The rows of the Boards page (#877, plan §4.7). The tree says what is where, `GET /boards` when each board
 * was updated and by whom; neither has every board of a very large organisation, a search of the server has. Pure.
 */
import type { BoardListItem, BoardPage } from '../../api/types';
import { fold } from '../../shell/tree/filter';
import {
  boardNode,
  boardsIn,
  byName,
  type BoardNode,
  type FolderNode,
  type ParentNode,
  type TreeModel,
} from '../../shell/tree/model';

/** So many boards are listed of a search. */
export const FOUND_MAX = 1000;

export interface BoardRow {
  readonly kind: 'board';
  readonly node: BoardNode;
  /** Null: not known. */
  readonly ms: number | null;
  readonly by: string;
}
export interface FolderRow {
  readonly kind: 'folder';
  readonly node: FolderNode;
  /** The boards in it and in the folders in it; null: the tree was cut. */
  readonly boards: number | null;
}
export type PageRow = BoardRow | FolderRow;

const boardRow = (node: BoardNode, b?: BoardListItem): BoardRow => ({
  kind: 'board',
  node,
  ms: b === undefined ? null : Date.parse(b.updatedAt),
  by: b?.updatedBy ?? '',
});
const folderRow = (node: FolderNode, cut: boolean): FolderRow => ({
  kind: 'folder',
  node,
  boards: cut ? null : boardsIn(node),
});

/** What a folder or an area holds, by name; at the top level of a cut tree also the boards it lacks. */
export function rowsIn(
  model: TreeModel,
  at: ParentNode,
  list: BoardPage | undefined,
  cut: boolean,
): PageRow[] {
  const items = list?.items ?? [];
  const known = new Map(items.map((b) => [b.uid, b]));
  const rows = at.items.map((n) =>
    n.kind === 'folder' ? folderRow(n, cut) : boardRow(n, known.get(n.uid)),
  );
  if (!cut || at.kind !== 'area') return rows;
  const lost = items.filter(
    (b) => !model.boards.has(b.uid) && (b.personal === true) === at.personal,
  );
  return [...rows, ...lost.map((b) => boardRow(boardNode(model, b), b))];
}

/** Every board of the list, as it comes: for when there is no tree. */
export const flatRows = (model: TreeModel, list: BoardPage): PageRow[] =>
  list.items.map((b) => boardRow(boardNode(model, b), b));

const newest = (a: BoardRow, b: BoardRow): number =>
  (b.ms ?? -Infinity) === (a.ms ?? -Infinity)
    ? byName(a.node, b.node)
    : (b.ms ?? -Infinity) - (a.ms ?? -Infinity);

/**
 * What `text` finds in both areas: folders by name, then boards by a part of the name or a whole tag, the
 * newest first. What this page has is searched at once; `found` is the server's answer.
 */
export function rowsFound(
  model: TreeModel,
  text: string,
  list: BoardPage | undefined,
  found: BoardPage | undefined,
  cut: boolean,
): { readonly rows: PageRow[]; readonly more: boolean } {
  const query = fold(text.trim());
  const has = (n: { readonly title: string }): boolean => fold(n.title).includes(query);
  const boards = new Map<string, BoardRow>();
  for (const b of list?.items ?? [])
    if (has(b) || b.tags?.includes(query) === true)
      boards.set(b.uid, boardRow(boardNode(model, b), b));
  for (const node of model.boards.values())
    if (!boards.has(node.uid) && has(node)) boards.set(node.uid, boardRow(node));
  for (const b of found?.items ?? []) boards.set(b.uid, boardRow(boardNode(model, b), b));
  return {
    rows: [
      ...[...model.folders.values()]
        .filter(has)
        .sort(byName)
        .map((f) => folderRow(f, cut)),
      ...[...boards.values()].sort(newest).slice(0, FOUND_MAX),
    ],
    more: boards.size > FOUND_MAX || found?.truncated === true,
  };
}
