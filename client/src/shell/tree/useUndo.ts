/**
 * Undo of a move in the board tree (#879, plan §7): the opposite move, unless someone has moved the row on
 * since; then it stays. It follows the rules of the move it is: what would show a private board to others
 * waits for a press in the dialog, and what others or alert rules would lose is asked by the server.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { invalidateMoved } from '../../boards/queries';
import type { TreeAsk } from './asks';
import { areaOf, nodeIn, parentAt, pathText, type TreeNode } from './model';
import { lossOf, publishes, sendMove, shareOf, undoneText, type Moved } from './moves';
import { isGone, refusal, tt } from './text';
import { useFreshModel } from './useFreshModel';

export function useUndo(
  tenant: string,
  onNote: (text: string) => void,
  onAsk: (ask: TreeAsk, moved: Moved) => void,
): (moved: Moved) => Promise<void> {
  const api = useApi();
  const queryClient = useQueryClient();
  const fresh = useFreshModel(tenant);
  const back = async (moved: Moved): Promise<void> => {
    const { node, to } = moved;
    const { model, truncated } = await fresh();
    // A cut tree may not have the row: then it is where it was moved to.
    const at: TreeNode | undefined =
      nodeIn(model, node) ?? (truncated ? { ...node, parent: to } : undefined);
    if (at === undefined) {
      onNote(tt('gone'));
      return;
    }
    if (at.parent.uid !== to.uid) {
      onNote(tt('did.movedOn', { title: at.title, to: pathText(at.parent) }));
      return;
    }
    // The old folder may be in the other area by now, or gone.
    const from = parentAt(model, node.parent.uid);
    if (from === undefined) {
      onNote(tt('did.undoGone', { title: node.title }));
      return;
    }
    const undoes: Moved = { ...moved, node: { ...node, parent: from } };
    const ask = { kind: 'move', node: at, to: from, undoes } as const;
    if (publishes(at, from, model.private)) {
      onAsk(ask, moved);
      return;
    }
    try {
      await sendMove(api, tenant, at, from);
    } catch (e) {
      const [loss, shares] = [lossOf(e), shareOf(e)];
      if (loss !== null) onAsk({ ...ask, asked: { to: from, loss } }, moved);
      else if (shares !== null) onAsk({ ...ask, shares }, moved);
      else throw e;
      return;
    }
    onNote(undoneText(undoes));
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
