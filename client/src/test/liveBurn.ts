/**
 * The live-vs-backtest burn fixture (`wire/fixtures/alert-burn/live.json`, #684 §5): the data the
 * evaluator itest runs, as backtest data with its lead, the rule spec, and the firing ticks the
 * evaluator records. Test support only; nothing in the app imports it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BacktestData } from '../alerts/core/simulate';
import type { AlertRuleSpec } from '../alerts/spec';

export interface LiveFixture {
  readonly interval: string;
  readonly for: string;
  readonly objective: number;
  readonly windows: { long: string; short: string; factor: number }[];
  readonly lead: number;
  readonly ticks: number;
  readonly series: { labels: Record<string, string>; values: (number | 'NaN')[] }[];
  /** Every state change of the window: [tick, labels, from, to], tick 0 the window's first. */
  readonly expect: [number, Record<string, string>, string, string][];
}

/** 2026-01-01T00:00:00Z: the fixture's first tick (its lead's). */
export const LIVE_T0 = Date.UTC(2026, 0, 1);
export const LIVE_STEP = 60_000;

export function liveFixture(): LiveFixture {
  const path = join(process.cwd(), '..', 'wire', 'fixtures', 'alert-burn', 'live.json');
  return JSON.parse(readFileSync(path, 'utf8')) as LiveFixture;
}

const num = (v: number | 'NaN'): number => (v === 'NaN' ? NaN : v);

/** The fixture's series from LIVE_T0, its lead ticks first. */
export function liveData(fx: LiveFixture = liveFixture()): BacktestData {
  return {
    startMs: LIVE_T0,
    stepMs: LIVE_STEP,
    n: fx.ticks,
    lead: fx.lead,
    series: fx.series.map((s, k) => ({
      key: `s${String(k)}`,
      labels: s.labels,
      values: Float64Array.from(s.values.map(num)),
      past: null,
    })),
    truncated: false,
  };
}

/** The fixture's rule as a spec on ref A. */
export function liveSpec(fx: LiveFixture = liveFixture(), title = 'checkout burn'): AlertRuleSpec {
  return {
    title,
    ownerTeam: 'payments',
    kind: 'sloBurn',
    queries: [{ ref: 'A', lang: 'promql', text: 'ratio' }],
    condition: { type: 'sloBurn', ref: 'A', objective: fx.objective, windows: fx.windows },
    interval: fx.interval,
    for: fx.for,
    severity: 'SEV1',
  };
}

/** The firing markers the evaluator records: (series index, time), in time then series order. */
export function liveFirings(fx: LiveFixture = liveFixture()): { series: number; t: number }[] {
  const w0 = LIVE_T0 + fx.lead * LIVE_STEP;
  const index = (labels: Record<string, string>): number =>
    fx.series.findIndex((s) => JSON.stringify(s.labels) === JSON.stringify(labels));
  return fx.expect
    .filter(([, , , to]) => to === 'firing')
    .map(([tick, labels]) => ({ series: index(labels), t: w0 + tick * LIVE_STEP }))
    .sort((a, b) => a.t - b.t || a.series - b.series);
}
