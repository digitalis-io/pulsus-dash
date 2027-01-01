/** Board list query helpers (plan #61 Part C §3.4). */
import type { QueryClient } from '@tanstack/react-query';
import { announceBoardTree } from './prefs';

/** The number of boards the sidebar's Recent group shows. */
export const RECENT_LIMIT = 5;

/**
 * After a create, rename, save, delete or return: the board list, the deleted boards, the tree and the sidebar groups show titles.
 * Starred and Recent are the same under every tenant, so the prefixes are invalidated. The rule list's
 * Board filter shows titles too.
 */
export async function invalidateBoardLists(qc: QueryClient): Promise<void> {
  await Promise.all([
    invalidateBoardFolders(qc),
    qc.invalidateQueries({ queryKey: ['boards'] }),
    qc.invalidateQueries({ queryKey: ['starred'] }),
    qc.invalidateQueries({ queryKey: ['recent'] }),
    qc.invalidateQueries({ queryKey: ['deletedBoards'] }),
  ]);
}

/**
 * After a move of a board or folder: one between Shared and Personal (#879) also changes the marks of the
 * lists and the links of alert rules. A rule that is open, perhaps with a draft, stays as it is; the others
 * are read again when they are opened.
 */
export async function invalidateMoved(qc: QueryClient, areas: boolean): Promise<void> {
  if (!areas) await invalidateBoardFolders(qc);
  else {
    qc.removeQueries({ queryKey: ['alertRule'], type: 'inactive' });
    await Promise.all([
      invalidateBoardLists(qc),
      qc.invalidateQueries({ queryKey: ['alertRules'] }),
    ]);
  }
}

/**
 * After a change to the folders (#877) or in them: the tree, here and in other tabs, the rule list's Board
 * filter, which shows a board's folder, and the history of a board that is open, which may have one row more.
 */
export async function invalidateBoardFolders(qc: QueryClient): Promise<void> {
  announceBoardTree();
  await Promise.all(
    ['boardTree', 'boardHistory', 'ruleFilterOption', 'ruleFilterOptionValue'].map((key) =>
      qc.invalidateQueries({ queryKey: [key] }),
    ),
  );
}
