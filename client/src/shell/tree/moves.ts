/**
 * Moves in the board tree (#877) and between its areas (#879, plan §7): the request, the server's
 * question before others lose something, and the words for both. No text says that a move hides or shows
 * a board unless Personal is private.
 */
import type { Api } from '../../api/Api';
import { isApiError, type BoardTree } from '../../api/types';
import { areaOf, boardsIn, pathText, type ParentNode, type TreeNode } from './model';
import { tt } from './text';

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

/** What the user has answered already. */
export interface Answer {
  /** Others may lose what the server said. */
  readonly confirm?: boolean;
  /** So many boards everyone may see. */
  readonly shares?: number;
}

export async function sendMove(
  api: Api,
  tenant: string,
  node: TreeNode,
  to: ParentNode,
  { confirm = false, shares }: Answer = {},
): Promise<void> {
  if (node.kind === 'board') await api.moveBoard(tenant, node.uid, to.uid, confirm, shares);
  else
    await api.updateFolder(tenant, node.uid, {
      parent: to.uid,
      ...(confirm ? { confirm } : {}),
      ...(shares === undefined ? {} : { shares }),
    });
}

/** `tree` with rows moved: by the row's key, the folder or area it goes to. */
export function withMoves(tree: BoardTree, moves: ReadonlyMap<string, string>): BoardTree {
  if (moves.size === 0) return tree;
  return {
    ...tree,
    folders: tree.folders.map((f) => ({ ...f, parent: moves.get(`f:${f.uid}`) ?? f.parent })),
    boards: tree.boards.map((b) => ({ ...b, folder: moves.get(`b:${b.uid}`) ?? b.folder })),
  };
}

/**
 * As far as this tree knows, the move shows to other people what only its owner saw: it waits for a press that
 * says so. The server has the last word (`shareOf`).
 */
export const publishes = (node: TreeNode, to: ParentNode, isPrivate: boolean): boolean =>
  isPrivate && areaOf(node).personal && !areaOf(to).personal;

/** The boards everyone would see; undefined: a cut tree doesn't say. */
export const publishCount = (node: TreeNode, whole: boolean): number | undefined =>
  node.kind === 'board' ? 1 : whole ? boardsIn(node) : undefined;

export function publishText(node: TreeNode, n: number | undefined): string {
  if (node.kind === 'board' || n === 0) return tt('share.it');
  if (n === undefined) return tt('share.some');
  return tt(`share.${n === 1 ? 'one' : 'many'}`, { n });
}

/** The boards the server says everyone would see, when `e` asks about that: nothing was written. */
export function shareOf(e: unknown): number | null {
  const hint = isApiError(e, 'conflict') ? e.detail.hint : undefined;
  const boards = hint?.['boards'];
  return hint?.['reason'] === 'share' && typeof boards === 'number' ? boards : null;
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
 * What the question says. That other people can't open the boards any more only when Personal is private,
 * which also a question without any rule means; else just that they leave Shared.
 */
export function lossTexts(loss: Loss, node: TreeNode, isPrivate: boolean): string[] {
  const what = isPrivate || !rulesLose(loss) ? 'lose' : 'leave';
  const n = node.kind === 'board' ? 0 : loss.boards;
  const out = [tt(`${what}.${n === 0 ? 'it' : n === 1 ? 'one' : 'many'}`, { n })];
  if (any(loss.links)) out.push(ruleText('links', loss.links));
  if (any(loss.filed)) out.push(ruleText('filed', loss.filed));
  return out;
}

/** The status line after a move. */
export function movedText(node: TreeNode, to: ParentNode, isPrivate: boolean): string {
  return publishes(node, to, isPrivate)
    ? tt('did.share', { title: node.title })
    : tt('did.move', { title: node.title, to: to.title });
}

/** The status line after Undo. */
export function undoneText({ node, refiled }: Moved): string {
  const back = tt('did.undo', { title: node.title, to: pathText(node.parent) });
  return refiled ? `${back}. ${tt('did.undoRules')}` : back;
}
