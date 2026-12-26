/**
 * Undo of a move in the board tree (#879, plan §7): the opposite move, sent without `confirm`. If the
 * server then asks because others lose the boards again, and nobody has moved them since, the user's
 * answer is known and it is sent again; if alert rules lose something, the user is asked.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { isApiError } from '../../api/types';
import { invalidateMoved } from '../../boards/queries';
import type { TreeAsk } from './asks';
import { areaOf, buildModel, type TreeNode } from './model';
import { lossOf, rulesLose, sendMove, undoneText, type Moved } from './moves';
import { refusal, tt } from './text';

export function useUndo(
  tenant: string,
  onNote: (text: string) => void,
  onAsk: (ask: TreeAsk) => void,
): (moved: Moved) => Promise<void> {
  const api = useApi();
  const queryClient = useQueryClient();
  /** The row as the server has it now. */
  const now = async ({ node }: Moved): Promise<TreeNode | undefined> => {
    const tree = await queryClient.query({
      queryKey: ['boardTree', tenant],
      queryFn: ({ signal }) => api.getBoardTree(tenant, signal),
      staleTime: 0,
    });
    const model = buildModel(tree);
    return (node.kind === 'board' ? model.boards : model.folders).get(node.uid);
  };
  const back = async (moved: Moved): Promise<void> => {
    const { node, to } = moved;
    try {
      await sendMove(api, tenant, node, node.parent, false);
    } catch (e) {
      const loss = lossOf(e);
      if (loss === null) throw e;
      const at = await now(moved);
      if (rulesLose(loss) || at?.parent.uid !== to.uid) {
        onAsk({ kind: 'move', node: at ?? node, asked: { to: node.parent, loss } });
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
      const { at, text } = refusal(e, node.parent.title);
      const gone = isApiError(e, 'invalid') && (at === '/folder' || at === '/parent');
      const unknown = gone && e.fields.some((f) => f.messageKey.endsWith('.unknown'));
      onNote(unknown ? tt('did.undoGone', { title: node.title }) : text);
    } finally {
      void invalidateMoved(queryClient, areaOf(node) !== areaOf(to));
    }
  };
}
