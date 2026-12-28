/**
 * Undo of a move in the board tree (#879, plan §7): the opposite move, unless someone has moved the row on
 * since; then it stays. It follows the rules of the move it is: what would show a private board to others
 * waits for a press in the dialog, and what others or alert rules would lose is asked by the server.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { invalidateMoved } from '../../boards/queries';
import type { TreeAsk } from './asks';
import { areaOf, buildModel, pathText, type TreeNode } from './model';
import { lossOf, publishes, sendMove, undoneText, type Moved } from './moves';
import { isGone, refusal, tt } from './text';

export function useUndo(
  tenant: string,
  onNote: (text: string) => void,
  onAsk: (ask: TreeAsk, moved: Moved) => void,
): (moved: Moved) => Promise<void> {
  const api = useApi();
  const queryClient = useQueryClient();
  /** The row as the server has it now; null: it is gone. Where a cut tree doesn't say, as it was moved. */
  const now = async ({
    node,
    to,
  }: Moved): Promise<{ readonly at: TreeNode | null; readonly isPrivate: boolean }> => {
    const tree = await queryClient.query({
      queryKey: ['boardTree', tenant],
      queryFn: ({ signal }) => api.getBoardTree(tenant, signal),
      staleTime: 0,
    });
    const model = buildModel(tree);
    const at = (node.kind === 'board' ? model.boards : model.folders).get(node.uid);
    return {
      at: at ?? (tree.truncated ? { ...node, parent: to } : null),
      isPrivate: model.private,
    };
  };
  const back = async (moved: Moved): Promise<void> => {
    const { node, to } = moved;
    const { at, isPrivate } = await now(moved);
    if (at === null) {
      onNote(tt('gone'));
      return;
    }
    if (at.parent.uid !== to.uid) {
      onNote(tt('did.movedOn', { title: at.title, to: pathText(at.parent) }));
      return;
    }
    const from = node.parent;
    if (publishes(at, from, isPrivate)) {
      onAsk({ kind: 'move', node: at, to: from, undoes: moved }, moved);
      return;
    }
    try {
      await sendMove(api, tenant, at, from, false);
    } catch (e) {
      const loss = lossOf(e);
      if (loss === null) throw e;
      onAsk({ kind: 'move', node: at, asked: { to: from, loss }, undoes: moved }, moved);
      return;
    }
    onNote(undoneText(moved));
  };
  return async (moved) => {
    const { node, to } = moved;
    try {
      await back(moved);
    } catch (e) {
      onNote(
        isGone(e) ? tt('did.undoGone', { title: node.title }) : refusal(e, node.parent.title).text,
      );
    } finally {
      void invalidateMoved(queryClient, areaOf(node) !== areaOf(to));
    }
  };
}
