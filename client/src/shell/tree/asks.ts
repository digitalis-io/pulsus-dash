/** What a menu of the board tree asks for (#877): the dialog to open and the row it is about. */
import type { BoardNode, FolderNode, ParentNode, RowNode, TreeNode } from './model';
import type { Loss, Moved } from './moves';

export type TreeAsk =
  | { readonly kind: 'newBoard'; readonly parent: ParentNode }
  | { readonly kind: 'newFolder'; readonly parent: ParentNode }
  | {
      readonly kind: 'import';
      readonly parent: ParentNode;
      /** The files that were dropped. */
      readonly files?: readonly File[];
    }
  /** What an import made of the board (#888). */
  | { readonly kind: 'importReport'; readonly node: BoardNode }
  | { readonly kind: 'renameFolder'; readonly node: FolderNode }
  | { readonly kind: 'deleteFolder'; readonly node: FolderNode }
  | { readonly kind: 'renameBoard'; readonly node: BoardNode }
  | { readonly kind: 'deleteBoard'; readonly node: BoardNode }
  | { readonly kind: 'copyBoard'; readonly node: BoardNode }
  | {
      readonly kind: 'move';
      readonly node: TreeNode;
      /** Where to, chosen beforehand. */
      readonly to?: ParentNode;
      /** The server's question about a move to `to`, asked at once (#879): a drop or an Undo that takes something. */
      readonly asked?: { readonly to: ParentNode; readonly loss: Loss };
      /** The boards everyone would see in `to`, as the server said. */
      readonly shares?: number;
      /** It takes this move back. */
      readonly undoes?: Moved;
    };

/** The row the focus returns to; the rows around it are what it falls back to. */
export const rowOf = (ask: TreeAsk): RowNode => ('node' in ask ? ask.node : ask.parent);
