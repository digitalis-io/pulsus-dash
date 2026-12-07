/**
 * The chart route warm-up (#649): as a route that draws charts opens (a board, Explore › Metrics),
 * the work its first charts wait for starts beside the session, the board and the queries rather
 * than after them:
 *
 * - the PromQL language at once: a panel plans no query until it knows the query's shape, and the
 *   language is a lazy chunk (`useQueryLanguage`);
 * - the chart engine after the first paint (`startChartEngine`): its module, wasm (at low
 *   priority), render worker and pool workers, so the first chart binds to an engine that is up.
 *
 * Once per page: later navigations (another board, a variable pick that revalidates the routes)
 * start nothing again. A route without charts starts nothing (PRF-009: no engine with no chart
 * route open). The engine's WebGPU → WebGL2 → Canvas 2D order and its fallbacks are unchanged; a
 * page that draws on Canvas 2D only loads no engine.
 */
import { preloadQueryLanguage } from '../boards/useQueryLanguage';

/** A board, or Explore › Metrics: the routes whose first view is charts. */
const CHART_PATH = /^\/t\/[^/]+\/(?:board\/[^/]+|explore\/metrics)$/;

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
  let started = false;
  return (pathname) => {
    if (started || !isChartPath(pathname)) return;
    started = true;
    d.language();
    d.afterPaint(d.engine);
  };
}
