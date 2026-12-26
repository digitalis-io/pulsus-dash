/**
 * Moves in the board tree (#877) and between its areas (#879, plan §7): the request, the server's
 * question before others lose something, and the words for both. No text says that a move hides or shows
 * a board unless Personal is private.
 */
import type { Api } from '../../api/Api';
import { isApiError } from '../../api/types';
import { areaOf, pathText, type ParentNode, type TreeNode } from './model';
import { countText, tt } from './text';

/** Alert rules a move is about: how many the user can read, and whether there are others. */
export interface RuleCount {
  readonly count: number;
  readonly hidden: boolean;
}
/** What others lose by a move to Personal, counted by the server. */
export interface Loss {
  readonly boards: number;
  /** Rules that lose their link to a board. */
  readonly links: RuleCount;
  /** Rules filed in the folder, which go to Shared's top level. */
  readonly filed: RuleCount;
}

/** A move that was made, for its Undo. */
export interface Moved {
  /** As it was before. */
  readonly node: TreeNode;
  readonly to: ParentNode;
  /** Alert rules left the folder; they stay where they are when it moves back. */
  readonly refiled: boolean;
}

export async function sendMove(
  api: Api,
  tenant: string,
  node: TreeNode,
  to: ParentNode,
  confirm: boolean,
): Promise<void> {
  if (node.kind === 'board') await api.moveBoard(tenant, node.uid, to.uid, confirm);
  else
    await api.updateFolder(tenant, node.uid, {
      parent: to.uid,
      ...(confirm ? { confirm } : {}),
    });
}

function ruleCount(v: unknown): RuleCount {
  const c = (typeof v === 'object' && v !== null ? v : {}) as Partial<Record<string, unknown>>;
  return { count: typeof c['count'] === 'number' ? c['count'] : 0, hidden: c['hidden'] === true };
}

/** The server's question, when `e` is one: nothing was written. */
export function lossOf(e: unknown): Loss | null {
  const hint = isApiError(e, 'conflict') ? e.detail.hint : undefined;
  if (hint?.['reason'] !== 'confirm') return null;
  const boards = hint['boards'];
  return {
    boards: typeof boards === 'number' ? boards : 0,
    links: ruleCount(hint['links']),
    filed: ruleCount(hint['filed']),
  };
}

const any = (c: RuleCount): boolean => c.count > 0 || c.hidden;

/** Alert rules lose something, not only people. */
export const rulesLose = (loss: Loss): boolean => any(loss.links) || any(loss.filed);

function ruleText(what: 'links' | 'filed', c: RuleCount): string {
  if (c.count === 0) return tt(`lose.${what}.hidden`);
  const of = c.count === 1 ? 'one' : 'many';
  return tt(`lose.${what}.${of}${c.hidden ? 'More' : ''}`, { n: c.count });
}

/**
 * What the question says. That others lose the boards only where they could not see them any more: when
 * Personal is private, which also a question without any rule means.
 */
export function lossTexts(loss: Loss, node: TreeNode, isPrivate: boolean): string[] {
  const out: string[] = [];
  if (isPrivate || !rulesLose(loss))
    out.push(
      node.kind === 'board' || loss.boards === 0
        ? tt('lose.board')
        : tt('lose.boards', { what: countText(loss.boards, 0) }),
    );
  if (any(loss.links)) out.push(ruleText('links', loss.links));
  if (any(loss.filed)) out.push(ruleText('filed', loss.filed));
  return out;
}

/** The status line after a move. */
export function movedText(node: TreeNode, to: ParentNode, isPrivate: boolean): string {
  const shared = areaOf(node).personal && !areaOf(to).personal;
  return shared && isPrivate
    ? tt('did.share', { title: node.title })
    : tt('did.move', { title: node.title, to: to.title });
}

/** The status line after Undo. */
export function undoneText({ node, refiled }: Moved): string {
  const back = tt('did.undo', { title: node.title, to: pathText(node.parent) });
  return refiled ? `${back}. ${tt('did.undoRules')}` : back;
}
