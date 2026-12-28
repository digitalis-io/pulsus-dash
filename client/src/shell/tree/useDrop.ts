/**
 * A row that was dropped (#877, plan §4.6). Its move shows at once and goes back, with the reason, when the
 * server refuses it. Between the areas (#879) it is as careful as Move to…: what goes to Personal stays
 * until the server has agreed, for it may ask first, and what would show a private board to others is only
 * chosen in the dialog, where a press moves it. The server refuses that too when this tree was too old to know.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { BoardTree } from '../../api/types';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { invalidateMoved } from '../../boards/queries';
import type { TreeAsk } from './asks';
import { areaOf, nodeIn, parentAt, type ParentNode, type TreeNode } from './model';
import { lossOf, movedText, publishes, sendMove, shareOf, withMoves } from './moves';
import { refusal, tt } from './text';
import type { Note } from './TreeNote';
import { useFreshModel } from './useFreshModel';

interface Dropped {
  readonly to: string;
  /** `shown`: where it goes to; `done`: the server has it, and the tree as read may not yet. */
  readonly is: 'waiting' | 'shown' | 'done';
}

export function useDrop(
  tenant: string,
  tree: BoardTree,
  onNote: (note: Note) => void,
  /** Opens a dialog, unless one is open already: then the text is said instead. */
  onAsk: (ask: TreeAsk, else_: string) => void,
) {
  const api = useApi();
  const queryClient = useQueryClient();
  const fresh = useFreshModel(tenant);
  const [moves, setMoves] = useState<ReadonlyMap<string, Dropped>>(new Map());
  const [read, setRead] = useState(tree);
  if (read !== tree) {
    // The tree has what was done.
    setRead(tree);
    setMoves(new Map([...moves].filter(([, m]) => m.is !== 'done')));
  }
  const put = (key: string, move: Dropped | null): void => {
    setMoves((all) => {
      const next = new Map(all);
      if (move === null) next.delete(key);
      else next.set(key, move);
      return next;
    });
  };
  /** This tree is too old: the dialog is about the one the server has. */
  const askShare = async (
    node: TreeNode,
    to: ParentNode,
    shares: number,
    later: string,
  ): Promise<void> => {
    const model = await fresh().then(
      (f) => f.model,
      () => null,
    );
    const now = model === null ? to : parentAt(model, to.uid);
    if (now === undefined) onNote({ text: later });
    else {
      const at = model === null ? node : (nodeIn(model, node) ?? node);
      onAsk({ kind: 'move', node: at, to: now, shares }, later);
    }
  };
  const send = async (node: TreeNode, to: ParentNode, isPrivate: boolean): Promise<void> => {
    const areas = areaOf(node) !== areaOf(to);
    const hides = areas && areaOf(to).personal;
    put(node.key, { to: to.uid, is: hides ? 'waiting' : 'shown' });
    try {
      await sendMove(api, tenant, node, to);
      put(node.key, { to: to.uid, is: 'done' });
      queryClient.setQueryData<BoardTree>(
        ['boardTree', tenant],
        (t) => t && withMoves(t, new Map([[node.key, to.uid]])),
      );
      onNote({ text: movedText(node, to, isPrivate), undo: { node, to, refiled: false } });
    } catch (e) {
      put(node.key, null);
      const { title } = node;
      const [loss, shares] = [lossOf(e), shareOf(e)];
      const later = tt('did.askLater', { title });
      if (loss !== null) onAsk({ kind: 'move', node, asked: { to, loss } }, later);
      else if (shares !== null) await askShare(node, to, shares, later);
      else if (isApiError(e, 'network')) onNote({ text: tt('did.unknown', { title }) });
      else onNote({ text: tt('did.refused', { title, why: refusal(e, to.title, true).text }) });
    } finally {
      void invalidateMoved(queryClient, areas);
    }
  };
  return {
    /** The tree as it shows: with the moves the server may not have answered yet. */
    tree: useMemo(
      () =>
        withMoves(
          tree,
          new Map([...moves].flatMap(([k, m]) => (m.is === 'waiting' ? [] : [[k, m.to]]))),
        ),
      [tree, moves],
    ),
    /** The rows whose move the server has not answered. */
    waiting: useMemo(() => [...moves].filter(([, m]) => m.is !== 'done').map(([k]) => k), [moves]),
    /** Those of them that stay where they are until then. */
    held: useMemo(() => [...moves].filter(([, m]) => m.is === 'waiting').map(([k]) => k), [moves]),
    drop: (node: TreeNode, to: ParentNode, isPrivate: boolean): void => {
      const { title } = node;
      if (publishes(node, to, isPrivate))
        onAsk({ kind: 'move', node, to }, tt('did.askLater', { title }));
      else void send(node, to, isPrivate);
    },
  };
}
