/**
 * The burn windows of an SLO burn condition (T16-041; #684 §3.2): the TS twin of Go's
 * `alertcore.BurnScores`, in the same integers, so both cores give the same doubles. The corpora
 * `wire/fixtures/alert-burn/` hold them to it.
 */
import type { BacktestData, BacktestSeries } from './simulate';
import type { Condition } from './types';

/** A ratio in units of 10⁻⁹. */
const RATIO_SCALE = 1_000_000_000;
/** The least score of a tick that holds: just above 1. */
const SCORE_FLOOR = 1 + 2 ** -52;

const finite = (x: number): boolean => x === x && x !== Infinity && x !== -Infinity;

/**
 * The burn score of every tick of one series into `out`. A NaN or ±Infinity value has no data
 * and scores NaN; it adds nothing to later windows. Every other value is clamped to [0, 1] and
 * read in units of 10⁻⁹. A window of w ticks ending at i holds the finite samples of
 * [i − w + 1, i] (clipped at 0), summed exactly from prefix sums (every sum stays below 2⁵³). A
 * pair burns over its factor when sum × 100 > factorQ × budgetQ × count in both its windows; the
 * tick holds when some pair does. The score is the greatest pair's min(long burn, short burn) ÷
 * factor, raised just above 1 when the tick holds and capped at 1 when it does not.
 */
export function burnScores(values: Float64Array, c: Condition, out: Float64Array): void {
  const n = values.length;
  const sums = new Float64Array(n + 1);
  const counts = new Float64Array(n + 1);
  for (let k = 0; k < n; k++) {
    const x = values[k] ?? NaN;
    let s = sums[k] ?? 0;
    let m = counts[k] ?? 0;
    if (finite(x)) {
      s += Math.round(Math.min(Math.max(x, 0), 1) * RATIO_SCALE);
      m++;
    }
    sums[k + 1] = s;
    counts[k + 1] = m;
  }
  const bq = c.budgetQ ?? 0;
  const windows = c.windows ?? [];
  for (let i = 0; i < n; i++) {
    if (!finite(values[i] ?? NaN)) {
      out[i] = NaN;
      continue;
    }
    let hold = false;
    let best = -Infinity;
    const top = sums[i + 1] ?? 0;
    const topN = counts[i + 1] ?? 0;
    for (const w of windows) {
      const jl = Math.max(0, i + 1 - w.longTicks);
      const js = Math.max(0, i + 1 - w.shortTicks);
      const sl = top - (sums[jl] ?? 0);
      const cl = topN - (counts[jl] ?? 0);
      const ss = top - (sums[js] ?? 0);
      const cs = topN - (counts[js] ?? 0);
      const bound = w.factorQ * bq;
      if (cl > 0 && cs > 0 && sl * 100 > bound * cl && ss * 100 > bound * cs) hold = true;
      const bl = sl / (cl * bq * 10);
      const bs = ss / (cs * bq * 10);
      const m = bs < bl ? bs : bl;
      const s = (m * 1000) / w.factorQ;
      if (s > best) best = s;
    }
    out[i] = hold ? (best > SCORE_FLOOR ? best : SCORE_FLOOR) : best < 1 ? best : 1;
  }
}

/** The series' values from `lead` on: a view, no copy. */
const tail = (s: BacktestSeries, lead: number): BacktestSeries => ({
  ...s,
  values: s.values.subarray(lead),
  past: s.past === null ? null : s.past.subarray(lead),
});

/**
 * The window of `d`: its ticks from `lead` on, as views of its arrays, lead 0. A burn rule's
 * chart and figures read this; its simulation reads `burnData`.
 */
export function windowOf(d: BacktestData): BacktestData {
  const lead = d.lead ?? 0;
  if (lead === 0) return d;
  return {
    startMs: d.startMs + lead * d.stepMs,
    stepMs: d.stepMs,
    n: d.n - lead,
    series: d.series.map((s) => tail(s, lead)),
    truncated: d.truncated,
  };
}

/** No values: a series outside a shard's range. */
const NONE = new Float64Array(0);

/**
 * The burn scores of `d`'s window under `c`: each series' scores over its whole length (the lead
 * feeds the windows), then only the window's ticks. A tick without a finite raw value scores NaN,
 * so it is no data, as the evaluator's missing point is (T16 §4.1).
 *
 * With `range`, only its series are scored (a shard's, #684 §4.4); the others have no values.
 * With `into`, series k's scores are written into `into[k]` when it has the series' length (else
 * a new array is put there): a shard re-scores each policy into the same buffers.
 */
export function burnData(
  d: BacktestData,
  c: Condition,
  range?: { readonly from: number; readonly to: number },
  into?: (Float64Array | undefined)[],
): BacktestData {
  const lead = d.lead ?? 0;
  const from = range?.from ?? 0;
  const to = range?.to ?? d.series.length;
  const series = d.series.map((s, k): BacktestSeries => {
    if (k < from || k >= to) return { key: s.key, labels: s.labels, values: NONE, past: null };
    let out = into?.[k];
    if (out?.length !== s.values.length) {
      out = new Float64Array(s.values.length);
      if (into !== undefined) into[k] = out;
    }
    burnScores(s.values, c, out);
    return { key: s.key, labels: s.labels, values: out.subarray(lead), past: null };
  });
  return {
    startMs: d.startMs + lead * d.stepMs,
    stepMs: d.stepMs,
    n: d.n - lead,
    series,
    truncated: d.truncated,
  };
}

/** The longest window of a burn condition, in ticks (0 for none or another condition). */
export function longestTicks(c: Condition): number {
  let l = 0;
  for (const w of c.windows ?? []) if (w.longTicks > l) l = w.longTicks;
  return l;
}
