/**
 * The chart route warm-up (#649): as a route that draws charts opens (a board, Explore › Metrics),
 * the work its first charts wait for starts beside the session, the board and the queries rather
 * than after them:
 *
 * - the PromQL language at once: a query plans nothing until it knows the query's shape, and the
 *   language is a lazy chunk (`useQueryLanguage`). A board whose cached copy (the page's board
 *   query cache) shows no PromQL panel skips it (#752); a board never seen starts it, beside its
 *   own read. The board's read then starts any other language its panels use (`boardLanguages`);
 * - the chart engine after the first paint (`startChartEngine`): its module, wasm (at low
 *   priority), render worker and pool workers, so the first chart binds to an engine that is up.
 *
 * Each once per page: later navigations (another board, a variable pick that revalidates the
 * routes) start nothing again. A route without charts starts nothing (PRF-009: no engine with no
 * chart route open). The engine's WebGPU → WebGL2 → Canvas 2D order and its fallbacks are unchanged; a
 * page that draws on Canvas 2D only loads no engine.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { Board } from '../api/types';
import { boardLanguages } from '../boards/boardLanguages';
import { preloadQueryLanguage } from '../boards/useQueryLanguage';
import type { LangId } from '../editor/lang/types';

/** A board, or Explore › Metrics: the routes whose first view is charts. */
const CHART_PATH = /^\/t\/[^/]+\/(?:board\/[^/]+|explore\/metrics)$/;
/** A board: its tenant (1) and uid (2). */
const BOARD_PATH = /^\/t\/([^/]+)\/board\/([^/]+)$/;

export function isChartPath(pathname: string): boolean {
  return CHART_PATH.test(pathname);
}

export interface WarmupDeps {
  /** Starts the PromQL language's import. */
  readonly language: () => void;
  /** Starts the chart engine's boot. */
  readonly engine: () => void;
  /** Runs `run` once the page has painted. */
  readonly afterPaint: (run: () => void) => void;
  /**
   * The languages of a cached copy of the board at `pathname`, or null when there is none (#752).
   * Absent: no board is known, so every board starts PromQL.
   */
  readonly boardLanguages?: (pathname: string) => readonly LangId[] | null;
}

/**
 * The languages of the board at `pathname` as the board query cache holds it (`BoardPage`'s
 * `['board', tenant, uid]`), or null when the cache has no copy (or the path is not a board). The
 * board is not persisted beyond the page's query cache, so a reload knows no board.
 */
export function cachedBoardLanguages(
  queryClient: QueryClient,
): (pathname: string) => readonly LangId[] | null {
  return (pathname) => {
    const m = BOARD_PATH.exec(pathname);
    if (m === null) return null;
    const board = queryClient.getQueryData<Board>(['board', m[1], m[2]]);
    return board === undefined ? null : boardLanguages(board.spec);
  };
}

/** After the next paint: the frame's callback runs before it, the task after it. */
function afterNextPaint(run: () => void): void {
  if (typeof requestAnimationFrame !== 'function') {
    setTimeout(run, 0);
    return;
  }
  requestAnimationFrame(() => {
    setTimeout(run, 0);
  });
}

/** The browser's warm-up, reading the page's board query cache. */
export function browserWarmupDeps(queryClient: QueryClient): WarmupDeps {
  return { ...BROWSER, boardLanguages: cachedBoardLanguages(queryClient) };
}

const BROWSER: WarmupDeps = {
  language: () => {
    preloadQueryLanguage('promql');
  },
  engine: () => {
    // A chunk that fails to load is not reported here: the first chart's own import reports it.
    import('../engine/index').then(
      (m) => {
        m.startChartEngine();
      },
      () => undefined,
    );
  },
  afterPaint: afterNextPaint,
};

/** The warm-up of one page: call it with each navigation's pathname. */
export function createChartWarmup(d: WarmupDeps = BROWSER): (pathname: string) => void {
  let engine = false;
  let language = false;
  return (pathname) => {
    if (!isChartPath(pathname)) return;
    // A board starts PromQL unless a cached copy of it shows no PromQL panel (#752); a board never
    // seen starts it here, before its own read (#649).
    const cached = BOARD_PATH.test(pathname) ? (d.boardLanguages?.(pathname) ?? null) : null;
    if (!language && (cached === null || cached.includes('promql'))) {
      language = true;
      d.language();
    }
    if (!engine) {
      engine = true;
      d.afterPaint(d.engine);
    }
  };
}
