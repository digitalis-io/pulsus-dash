/** What a menu of the board tree asks for (#877): the dialog to open and the row it is about. */
import type { BoardNode, FolderNode, ParentNode, TreeNode } from './model';

export type TreeAsk =
  | { readonly kind: 'newBoard'; readonly parent: ParentNode }
  | { readonly kind: 'newFolder'; readonly parent: ParentNode }
  | { readonly kind: 'renameFolder'; readonly node: FolderNode }
  | { readonly kind: 'deleteFolder'; readonly node: FolderNode }
  | { readonly kind: 'renameBoard'; readonly node: BoardNode }
  | { readonly kind: 'deleteBoard'; readonly node: BoardNode }
  | { readonly kind: 'move'; readonly node: TreeNode };

/** The row the focus returns to, and the one it falls back to; null: the Boards row. */
export function rowOf(ask: TreeAsk): TreeNode | null {
  if ('node' in ask) return ask.node;
  return ask.parent.kind === 'area' ? null : ask.parent;
}
