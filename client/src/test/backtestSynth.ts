/**
 * Seeded backtest data and rules (#578 §5): the property test's random cases and the
 * `bench:backtest-drag` series. Test and bench support only: nothing in the app imports it but the
 * backtest drag harness (`dev/BacktestDragHarness.tsx`, on the Vite dev server only).
 */
import type { BacktestData, BacktestSeries, Simulation } from '../alerts/core/simulate';
import type { CoreRule, Policy, Severity, State } from '../alerts/core/types';

/** mulberry32: a small seeded PRNG in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export type Rng = () => number;

/** An integer in [lo, hi]. */
export const int = (rng: Rng, lo: number, hi: number): number =>
  lo + Math.floor(rng() * (hi - lo + 1));

export function pick<T>(rng: Rng, xs: readonly T[]): T {
  const x = xs[Math.floor(rng() * xs.length)];
  if (x === undefined) throw new Error('pick: empty list');
  return x;
}

/** 2026-01-01T00:00:00Z. */
export const T0 = Date.UTC(2026, 0, 1);

const POLICIES: readonly Policy[] = ['alert', 'ignore', 'keepLast', 'ok'];
const SEVERITIES: readonly Severity[] = ['SEV1', 'SEV2', 'SEV3', 'SEV4'];

/** A random rule over every kind, condition, policy, timing and damping the core evaluates. */
export function randomRule(rng: Rng, intervalMs: number): CoreRule {
  const base = {
    intervalMs,
    forMs: pick(rng, [0, 0, 60_000, 120_000, 300_000, 600_000]),
    keepFiringMs: pick(rng, [0, 0, 60_000, 180_000]),
    severity: pick(rng, SEVERITIES),
    noData: pick(rng, POLICIES),
    error: pick(rng, POLICIES),
    damping: rng() < 0.4,
  };
  const none = { value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };
  if (rng() < 0.2) {
    return {
      ...base,
      kind: 'absence',
      cond: {
        ...none,
        type: 'noData',
        op: '',
        overMs: pick(rng, [60_000, 180_000, 300_000, 600_000]),
      },
    };
  }
  switch (int(rng, 0, 2)) {
    case 0:
      return {
        ...base,
        kind: 'threshold',
        cond: {
          ...none,
          type: 'threshold',
          op: pick(rng, ['above', 'below']),
          value: int(rng, 0, 10),
        },
      };
    case 1: {
      const low = int(rng, 0, 6);
      return {
        ...base,
        kind: 'threshold',
        cond: {
          ...none,
          type: 'range',
          op: pick(rng, ['inside', 'outside']),
          low,
          high: low + int(rng, -1, 5),
        },
      };
    }
    default: {
      const percent = rng() < 0.5;
      return {
        ...base,
        kind: 'threshold',
        cond: {
          ...none,
          type: 'change',
          op: pick(rng, ['increase', 'decrease']),
          by: percent ? int(rng, -5, 10) * 10 : int(rng, -5, 5),
          percent,
          overMs: pick(rng, [60_000, 90_000, 300_000]),
        },
      };
    }
  }
}

/** n values in runs of 1 to maxRun equal integers 0–10, with NaN runs at about nanRate. */
function runs(rng: Rng, n: number, maxRun: number, nanRate: number): Float64Array {
  const out = new Float64Array(n);
  let i = 0;
  while (i < n) {
    const len = int(rng, 1, maxRun);
    let v: number = int(rng, 0, 10);
    if (rng() < nanRate) v = NaN;
    else if (rng() < 0.02) v = rng() < 0.5 ? Infinity : -Infinity;
    for (let k = 0; k < len && i < n; k++, i++) out[i] = v;
  }
  return out;
}

/**
 * Random backtest data: 1–6 series of 50–600 ticks, runs up to 200 ticks long (so whole blocks are
 * uniform), 0–20 % NaN, some series starting late, and random pasts.
 */
export function randomData(rng: Rng): BacktestData {
  const n = int(rng, 50, 600);
  const stepMs = pick(rng, [30_000, 60_000]);
  const nanRate = rng() * 0.2;
  const series: BacktestSeries[] = [];
  const count = int(rng, 1, 6);
  for (let s = 0; s < count; s++) {
    const values = runs(rng, n, pick(rng, [3, 20, 200]), nanRate);
    if (rng() < 0.3) values.fill(NaN, 0, int(rng, 0, n - 1));
    const past = rng() < 0.85 ? runs(rng, n, pick(rng, [3, 20, 200]), 0.05) : null;
    if (past !== null && rng() < 0.3) {
      for (let i = 0; i < n; i++) if (rng() < 0.05) past[i] = 0;
    }
    series.push({ key: `k${String(s)}`, labels: { s: String(s) }, values, past });
  }
  return { startMs: T0 + int(rng, 0, 59) * 1_000, stepMs, n, series, truncated: false };
}

/**
 * The bench's data (`bench:backtest-drag`): `series` series of `n` ticks at 1 m, a daily cycle
 * around a per-series level, uniform noise of total width `noise` (the default 0.01 is well below
 * a minute's change at a crossing, so a threshold is crossed cleanly about twice a day; 1, ±0.5,
 * makes the series chatter at every crossing), and a few short gaps; no past.
 */
export function synthBacktest(seed: number, series: number, n: number, noise = 0.01): BacktestData {
  const rng = mulberry32(seed);
  const out: BacktestSeries[] = [];
  for (let s = 0; s < series; s++) {
    const values = new Float64Array(n);
    const level = 40 + rng() * 20;
    const amp = 5 + rng() * 25;
    const phase = rng() * 2 * Math.PI;
    for (let i = 0; i < n; i++) {
      values[i] = level + amp * Math.sin((2 * Math.PI * i) / 1_440 + phase) + (rng() - 0.5) * noise;
    }
    for (let g = 0; g < 3; g++) {
      const at = int(rng, 0, n - 1);
      values.fill(NaN, at, Math.min(n, at + int(rng, 1, 30)));
    }
    out.push({
      key: s.toString(16).padStart(16, '0'),
      labels: { instance: `i-${String(s)}` },
      values,
      past: null,
    });
  }
  return { startMs: T0, stepMs: 60_000, n, series: out, truncated: false };
}

const MIN = 60_000;
const NONE = { value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };

/** A rule with defaults (threshold above 5, 1 m, for 0, alert policies, SEV2) and `over`. */
export function coreRule(over: Partial<CoreRule>): CoreRule {
  return {
    kind: 'threshold',
    cond: { ...NONE, type: 'threshold', op: 'above', value: 5 },
    intervalMs: MIN,
    forMs: 0,
    keepFiringMs: 0,
    severity: 'SEV2',
    noData: 'alert',
    error: 'alert',
    damping: false,
    ...over,
  };
}

/** One series `a` at 1 m from T0: values (NaN = no point) and an optional past. */
export function oneSeries(
  values: readonly number[],
  past: readonly number[] | null = null,
): BacktestData {
  const s: BacktestSeries = {
    key: 'a',
    labels: { s: 'a' },
    values: Float64Array.from(values),
    past: past === null ? null : Float64Array.from(past),
  };
  return { startMs: T0, stepMs: MIN, n: values.length, series: [s], truncated: false };
}

/** The state of a run's instance after each tick, from its history records. */
export function statesOf(sim: Simulation, series: number, d: BacktestData): State[] {
  const recs = sim.runs.find((r) => r.series === series)?.records ?? [];
  const out: State[] = [];
  let st: State = 'normal';
  let k = 0;
  for (let i = 0; i < d.n; i++) {
    const t = d.startMs + i * d.stepMs;
    for (; k < recs.length; k++) {
      const r = recs[k];
      if (r === undefined || r.t > t) break;
      if (r.history) st = r.to;
    }
    out.push(st);
  }
  return out;
}

/** A random SLO burn rule: 1–4 pairs on a 0.1 % or 1 % budget, every minute. */
export function burnRule(rng: Rng): CoreRule {
  const windows = [];
  for (let k = int(rng, 1, 4); k > 0; k--) {
    const longTicks = int(rng, 2, 120);
    windows.push({
      longTicks,
      shortTicks: int(rng, 1, longTicks - 1),
      factorQ: pick(rng, [14_400, 6_000, 3_000, 1_000, 500]),
    });
  }
  const none = { value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };
  return coreRule({
    kind: 'sloBurn',
    cond: { ...none, type: 'sloBurn', op: '', budgetQ: pick(rng, [100_000, 1_000_000]), windows },
    forMs: pick(rng, [0, 0, 2 * MIN, 5 * MIN]),
    keepFiringMs: pick(rng, [0, 0, 3 * MIN]),
    noData: pick(rng, ['alert', 'ignore', 'keepLast', 'ok'] as const),
    damping: rng() < 0.3,
  });
}

/** What `burnCase` varies beyond its defaults. */
export interface BurnCaseOptions {
  /** The most lead ticks (default 150). */
  readonly maxLead?: number;
  /** The most series (default 3). */
  readonly maxSeries?: number;
  /** Also ±Infinity samples, at about 1 % (default none). */
  readonly infinite?: boolean;
}

/**
 * Random ratios around the rule's first factor, with gaps, a lead of 0–`maxLead` ticks and
 * 1–`maxSeries` series.
 */
export function burnCase(rng: Rng, r: CoreRule, o: BurnCaseOptions = {}): BacktestData {
  const lead = int(rng, 0, o.maxLead ?? 150);
  const n = lead + int(rng, 50, 400);
  const w = r.cond.windows?.[0];
  const scale = ((w?.factorQ ?? 1000) / 1000) * (r.cond.budgetQ ?? 100_000) * 1e-8;
  const series = [];
  for (let k = int(rng, 1, o.maxSeries ?? 3); k > 0; k--) {
    const values = new Float64Array(n);
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (rng() < 0.15) v = rng() < 0.08 ? NaN : Math.round(rng() * 2.5 * scale * 1e9) / 1e9;
      values[i] = o.infinite === true && rng() < 0.01 ? (rng() < 0.5 ? Infinity : -Infinity) : v;
    }
    series.push({ key: `k${String(k)}`, labels: { s: String(k) }, values, past: null });
  }
  return { startMs: T0, stepMs: MIN, n, lead, series, truncated: false };
}
