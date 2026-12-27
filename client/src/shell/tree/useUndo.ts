/**
 * Undo of a move in the board tree (#879, plan §7): the opposite move, unless someone has moved the row on
 * since; then it stays. It is sent without `confirm`. If the server then asks because others lose the
 * boards again, the user's answer is known and it is sent again; if alert rules lose something, the user
 * is asked.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { invalidateMoved } from '../../boards/queries';
import type { TreeAsk } from './asks';
import { areaOf, buildModel, pathText, type TreeNode } from './model';
import { lossOf, rulesLose, sendMove, undoneText, type Moved } from './moves';
import { isGone, refusal, tt } from './text';

export function useUndo(
  tenant: string,
  onNote: (text: string) => void,
  onAsk: (ask: TreeAsk, moved: Moved) => void,
): (moved: Moved) => Promise<void> {
  const api = useApi();
  const queryClient = useQueryClient();
  /** The row as the server has it now; null: it is gone. Undefined: a cut tree doesn't say. */
  const now = async ({ node }: Moved): Promise<TreeNode | null | undefined> => {
    const tree = await queryClient.query({
      queryKey: ['boardTree', tenant],
      queryFn: ({ signal }) => api.getBoardTree(tenant, signal),
      staleTime: 0,
    });
    const model = buildModel(tree);
    const at = (node.kind === 'board' ? model.boards : model.folders).get(node.uid);
    return at ?? (tree.truncated ? undefined : null);
  };
  const back = async (moved: Moved): Promise<void> => {
    const { node, to } = moved;
    const at = await now(moved);
    if (at === null) {
      onNote(tt('gone'));
      return;
    }
    if (at !== undefined && at.parent.uid !== to.uid) {
      onNote(tt('did.movedOn', { title: at.title, to: pathText(at.parent) }));
      return;
    }
    try {
      await sendMove(api, tenant, node, node.parent, false);
    } catch (e) {
      const loss = lossOf(e);
      if (loss === null) throw e;
      if (rulesLose(loss)) {
        onAsk({ kind: 'move', node: at ?? node, asked: { to: node.parent, loss } }, moved);
        return;
      }
      await sendMove(api, tenant, node, node.parent, true);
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
