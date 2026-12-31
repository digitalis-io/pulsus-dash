/**
 * The application worker allowlist (ADR-0042 decision 2, T03-026): one `?worker&url` import per
 * application worker, each resolved by Vite at build time to that build's hashed, same-origin
 * worker entry (a missing worker fails the build). The `pulsus-app-workers` policy
 * (`./policy.ts`) admits exactly these URLs, and callers start a worker by its name here
 * (`spawnAppWorker('table')`), never by URL. A new application worker is one import line here and
 * its name in `APP_WORKERS`; it needs no CSP change. Engine workers are listed in
 * `engine/wasm/workerUrls.ts` instead, and `ci:worker-allowlist` keeps the two lists disjoint.
 */
import backtest from '../alerts/sim/backtest.worker.ts?worker&url';
import importer from '../import/importer.worker.ts?worker&url';
import trace from '../traces/read/trace.worker.ts?worker&url';
import table from '../vis/table/table.worker.ts?worker&url';
import histogram from '../vis/transforms/histogram.worker.ts?worker&url';

/** Each application worker's script URL of this build, by name. */
export const APP_WORKERS = {
  table,
  histogram,
  backtest,
  importer,
  trace,
} as const satisfies Readonly<Record<string, string>>;

/** The name of an application worker: its key in `APP_WORKERS`. */
export type AppWorkerName = keyof typeof APP_WORKERS;
