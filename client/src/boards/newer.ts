/**
 * What of a board only a newer version of the page knows (#888, T11-016): a member, or, from board spec v40 on, a
 * value of a member that is one of a list. The server has accepted the board, so such a value is newer, not wrong.
 */
import type { BoardSpec, PanelSpec } from '../api/types';
import { checkBoardSpec, isVisKind } from './spec';

/**
 * The refusals that a newer value gives: members with a list of names and nothing else to be wrong. Each version
 * that gives such a member adds its key. Numbers, texts and patterns have limits, not lists, and aren't here.
 */
const NEWER: ReadonlySet<string> = new Set([
  'board.json.unknownKey',
  'board.vis.kind.invalid',
  'board.variable.kind.invalid',
  'board.variable.allMode.invalid',
  'board.variable.sort.invalid',
  'board.variable.refresh.invalid',
  'board.legend.mode.invalid',
  'board.legend.placement.invalid',
  'board.legend.value.invalid',
  'board.axes.placement.invalid',
  'board.fields.match.invalid',
  'board.fields.axisPlacement.invalid',
  'board.unit.id.invalid',
  'board.thresholds.state.invalid',
  'board.thresholds.direction.invalid',
  'board.options.sort.invalid',
  'board.query.lang.invalid',
  'board.query.rankBy.invalid',
  'board.refresh.invalid',
]);

/** Whether a newer version wrote `spec`: this page shows what it knows of it and saves nothing. */
export const isNewerBoard = (spec: BoardSpec): boolean =>
  checkBoardSpec(spec).some((f) => NEWER.has(f.messageKey));

const LANGS: readonly string[] = ['promql', 'logql', 'expression'];

/** Whether only a newer version can draw `p`: its kind, or the language of one of its queries. */
export const isNewerPanel = (p: PanelSpec): boolean =>
  !isVisKind(p.vis.kind) ||
  [p.query, ...(p.queries ?? [])].some((q) => q !== undefined && !LANGS.includes(q.lang));
