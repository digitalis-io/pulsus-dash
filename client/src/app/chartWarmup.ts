/**
 * The chart route warm-up (#649): as a route that draws charts opens (a board, Explore › Metrics),
 * the work its first charts wait for starts beside the session, the board and the queries rather
 * than after them:
 *
 * - on Explore › Metrics, the PromQL language at once: a query plans nothing until it knows the
 *   query's shape, and the language is a lazy chunk (`useQueryLanguage`). A board starts no
 *   language here (#752): its read starts the languages its panels use (`boardLanguages`), so a
 *   board of widgets only loads no editor chunk;
 * - the chart engine after the first paint (`startChartEngine`): its module, wasm (at low
 *   priority), render worker and pool workers, so the first chart binds to an engine that is up.
 *
 * Each once per page: later navigations (another board, a variable pick that revalidates the
 * routes) start nothing again. A route without charts starts nothing (PRF-009: no engine with no
 * chart route open). The engine's WebGPU → WebGL2 → Canvas 2D order and its fallbacks are unchanged; a
 * page that draws on Canvas 2D only loads no engine.
 */
import { preloadQueryLanguage } from '../boards/useQueryLanguage';

/** A board, or Explore › Metrics: the routes whose first view is charts. */
const CHART_PATH = /^\/t\/[^/]+\/(?:board\/[^/]+|explore\/metrics)$/;
/** Explore › Metrics: its query is PromQL from the start. */
const METRICS_PATH = /^\/t\/[^/]+\/explore\/metrics$/;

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
  let engine = false;
  let language = false;
  return (pathname) => {
    if (!isChartPath(pathname)) return;
    if (!language && METRICS_PATH.test(pathname)) {
      language = true;
      d.language();
    }
    if (!engine) {
      engine = true;
      d.afterPaint(d.engine);
    }
  };
}
