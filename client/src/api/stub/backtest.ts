/**
 * The stub backtest routes (#578 §3.3): the server's grid (`OffsetGrid`) and synthetic answers
 * for `npm run dev` and the tests. The stub knows no rule ids, so every grid is the epoch grid
 * unless the caller passes an offset.
 */
import type { Completeness, PlannedQuery, RangeResult } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import { keyHash } from '../../dev/keyHash';
import { durationSeconds } from '../../alerts/core/rule';
import type {
  BacktestChunk,
  BacktestChunkRequest,
  BacktestContext,
  BacktestContextRequest,
} from '../types';

/**
 * The server's grid: the first tick ≥ from and the last ≤ to with t ≡ offset (mod step); null
 * when no tick is in [from, to].
 */
export function offsetGrid(
  fromMs: number,
  toMs: number,
  stepMs: number,
  offsetMs: number,
): { readonly startMs: number; readonly endMs: number } | null {
  const mod = (a: number, b: number): number => ((a % b) + b) % b;
  const startMs = fromMs + mod(offsetMs - fromMs, stepMs);
  const endMs = toMs - mod(toMs - offsetMs, stepMs);
  return startMs > endMs ? null : { startMs, endMs };
}

const COMPLETE: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};

/** A backtest chunk on the grid with `offsetMs`, of the series `value(series, t)` gives. */
export function stubBacktestChunk(
  req: BacktestChunkRequest,
  offsetMs: number,
  series: readonly Readonly<Record<string, string>>[],
  value: (series: number, t: number) => number,
): BacktestChunk {
  const step = durationSeconds(req.draft.interval) * 1_000 || 60_000;
  const past = req.pastMs ?? 0;
  const g = offsetGrid(req.from, req.to, step, offsetMs);
  if (g === null) return { ticks: 0 };
  const startMs = g.startMs - past;
  const endMs = g.endMs - past;
  const n = (endMs - startMs) / step + 1;
  const frames: SeriesFrame[] = series.map((labels, s) => {
    const timestamps = new Float64Array(n);
    const values = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      timestamps[i] = startMs + i * step;
      values[i] = value(s, startMs + i * step);
    }
    return { key: keyHash(labels), labels, timestamps, values };
  });
  const text = req.draft.queries.find((q) => q.ref === req.draft.condition.ref)?.text ?? '';
  const planned: PlannedQuery = {
    query: text,
    expanded: text,
    bytes: text.length,
    valueType: 'unknown',
    rateCandidate: false,
    rateApplied: false,
    histogram: false,
    stepMs: step,
  };
  const out: RangeResult = {
    planned,
    startMs,
    endMs,
    stepMs: step,
    series: frames,
    completeness: COMPLETE,
  };
  return out;
}

/** The stub context: every series in one group with the default timings, no incident source. */
export function stubBacktestContext(req: BacktestContextRequest): BacktestContext {
  return {
    groups: [{ key: 'rule', waitMs: 10_000, intervalMs: 300_000, repeatMs: 14_400_000 }],
    seriesGroups: req.series.map(() => [0]),
    policyVersion: 0,
    history: { available: false },
  };
}
