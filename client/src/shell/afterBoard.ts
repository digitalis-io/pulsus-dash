/**
 * When the menu's tree may load on a board's page (#877): the browser is idle also while it waits for
 * the board, so an idle callback alone would put the tree's files and read before the panels' queries.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { Board } from '../api/types';

/** The panels' first query is awaited this long once the board is in: a text panel sends none. */
export const QUERIES_MAX_MS = 2_000;
/** The board itself is awaited this long. */
export const BOARD_MAX_MS = 10_000;

/** The board has panels, in a section or outside one. */
const hasPanels = ({ spec }: Board): boolean =>
  spec.panels.length > 0 || spec.sections.some((s) => s.panels.length > 0);

/**
 * Calls `go` once: when a panel of the board has sent its query, or when there is none to wait for
 * (no panels, no board, or the limits above). The answer ends the wait.
 */
export function afterBoard(
  qc: QueryClient,
  tenant: string,
  uid: string,
  go: () => void,
): () => void {
  const cache = qc.getQueryCache();
  let queries = 0;
  const done = (): void => {
    end();
    go();
  };
  const check = (): void => {
    const sent = cache
      .findAll({ queryKey: ['data', 'panel', tenant] })
      .some(({ state: s }) => s.fetchStatus !== 'idle' || s.status !== 'pending');
    const board = qc.getQueryState<Board>(['board', tenant, uid]);
    const empty = board?.data !== undefined && !hasPanels(board.data);
    if (sent || board?.status === 'error' || empty) done();
    else if (board?.status === 'success' && queries === 0)
      queries = window.setTimeout(done, QUERIES_MAX_MS);
  };
  const most = window.setTimeout(done, BOARD_MAX_MS);
  const unsubscribe = cache.subscribe(check);
  function end(): void {
    unsubscribe();
    window.clearTimeout(most);
    window.clearTimeout(queries);
  }
  check();
  return end;
}
