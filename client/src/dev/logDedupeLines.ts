/**
 * The lines of the log harness page `log-dedupe` (#372, T26 §10 `golden:log-stream`): runs of
 * equal and similar lines of several levels, cycling every 26 entries, so Exact folds each run into
 * one row with its `×n` badge and Numbers and Signature fold more. Deterministic: the same `i` is
 * always the same line and level.
 */
import { LOG_LEVELS, type LogLevel } from '../data/logFrame';

interface Run {
  readonly line: string;
  readonly level: LogLevel;
  readonly count: number;
}

const RUNS: readonly Run[] = [
  { line: 'GET /api/orders 200 12ms', level: 'info', count: 3 },
  { line: 'GET /api/cart 200 8ms', level: 'info', count: 1 },
  { line: 'payment declined for order 4242', level: 'warn', count: 2 },
  { line: 'upstream timeout calling payments after 1500ms', level: 'error', count: 12 },
  { line: 'cache refresh done keys=97', level: 'debug', count: 1 },
  { line: 'GET /api/orders 200 12ms', level: 'info', count: 2 },
  { line: 'retry 3 of 5 for job 81', level: 'warn', count: 4 },
  { line: 'worker 4 heartbeat ok', level: 'info', count: 1 },
];
const CYCLE = RUNS.reduce((n, r) => n + r.count, 0);

function runOf(i: number): Run {
  let k = i % CYCLE;
  for (const r of RUNS) {
    if (k < r.count) return r;
    k -= r.count;
  }
  return RUNS[0] ?? { line: '', level: 'info', count: 1 };
}

export function dedupeLine(i: number): string {
  return runOf(i).line;
}

export function dedupeLevel(i: number): number {
  return LOG_LEVELS.indexOf(runOf(i).level);
}
