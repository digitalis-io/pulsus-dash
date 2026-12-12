/**
 * The backtest simulation (#578 §3.2, §4.2, §4.3; ALR-011, T16 §4.5 step 2): the rule's state
 * machine (`step`, T16-001) over the fetched series, as the evaluator would have stepped them
 * (`eval.evalTick`).
 *
 * Tick inputs (§4.2): with no series present and no instance yet, the placeholder is created
 * with noSeries; with none present every instance gets noSeries; otherwise each present series
 * its value (its instance is created at its first presence), each known absent series noSeries
 * and the placeholder value NaN. A change condition's past is `past[i]`, unknown when NaN.
 * Silences and maintenance are never active. Instances are never deleted.
 *
 * `simulateNaive` steps every instance on every tick. `simulate` steps an instance only on the
 * ticks where a step can do more than move `lastEval` (§4.3): presence changes and absent ticks,
 * condition edges, the timers (for, keep firing, the resolved hold, absence, each flap's window)
 * and the tick after one whose outbox damping holds. Before such a step `lastEval` is set to the
 * previous tick, as stepping every tick would have left it. Edges are found over 64-tick blocks:
 * a block with every point present whose condition is the same on all of it is skipped with one
 * comparison. `prop:backtest-sim-equivalence` holds the two equal.
 */
import { FLAP_WINDOW_MS, RESOLVED_HOLD_MS, newInstance, step } from './step';
import type { CoreRule, InstanceState, Result, Transition } from './types';

/** One joined series: NaN = no point. `past` is v(t − over) at the same index (change rules). */
export interface BacktestSeries {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly values: Float64Array;
  readonly past: Float64Array | null;
}

/** The joined backtest data: `n` ticks from `startMs`, `stepMs` apart. */
export interface BacktestData {
  readonly startMs: number;
  readonly stepMs: number;
  readonly n: number;
  readonly series: readonly BacktestSeries[];
  readonly truncated: boolean;
}

/** One instance's records: `series` is the series index, −1 the placeholder. */
export interface SimRun {
  readonly series: number;
  readonly records: readonly Transition[];
}

/** The runs: the placeholder's first (when it exists), then the series' in index order. */
export interface Simulation {
  readonly runs: readonly SimRun[];
}

/** One tick's input to one instance (the naive simulation's). */
export interface SimInput {
  readonly series: number;
  readonly t: number;
  readonly result: Result;
}

/** The block size of the edge search. */
const BLOCK = 64;

/** A change condition's compared quantity per tick, and where it is defined. */
interface ChangeArrays {
  /** Go's `holds` arithmetic: d, or d / |past| × 100 in percent mode. */
  readonly q: Float64Array;
  /** 0 where the condition is false whatever `by`: no point, no past, or past 0 in percent mode. */
  readonly ok: Uint8Array;
  readonly qmin: Float64Array;
  readonly qmax: Float64Array;
  /** Per block: 1 when every tick is ok. */
  readonly allOk: Uint8Array;
}

/** The data with its block summaries; prepared once per data. */
export interface Prepared {
  readonly data: BacktestData;
  readonly blocks: number;
  /** Per tick: 1 when at least one series has a point. */
  readonly anyPresent: Uint8Array;
  /** Per block: 1 when every tick has a point of some series. */
  readonly anyFull: Uint8Array;
  /** Per series: its first tick with a point, −1 for none. */
  readonly first: Int32Array;
  /** Per series and block: the least and greatest value, and 1 when every tick has a point. */
  readonly bmin: readonly Float64Array[];
  readonly bmax: readonly Float64Array[];
  readonly full: readonly Uint8Array[];
  /** The change arrays by op and mode, built on first use. */
  readonly change: Map<string, readonly ChangeArrays[]>;
}

/** The data's block summaries (O(series × ticks)). */
export function prepare(d: BacktestData): Prepared {
  const n = d.n;
  const blocks = Math.ceil(n / BLOCK);
  const anyPresent = new Uint8Array(n);
  const first = new Int32Array(d.series.length).fill(-1);
  const bmin: Float64Array[] = [];
  const bmax: Float64Array[] = [];
  const full: Uint8Array[] = [];
  d.series.forEach((s, k) => {
    const lo = new Float64Array(blocks).fill(Infinity);
    const hi = new Float64Array(blocks).fill(-Infinity);
    const f = new Uint8Array(blocks).fill(1);
    const v = s.values;
    for (let i = 0; i < n; i++) {
      const x = v[i] ?? NaN;
      const b = (i / BLOCK) | 0;
      if (Number.isNaN(x)) {
        f[b] = 0;
        continue;
      }
      if (first[k] === -1) first[k] = i;
      anyPresent[i] = 1;
      if (x < (lo[b] ?? Infinity)) lo[b] = x;
      if (x > (hi[b] ?? -Infinity)) hi[b] = x;
    }
    bmin.push(lo);
    bmax.push(hi);
    full.push(f);
  });
  const anyFull = new Uint8Array(blocks).fill(1);
  for (let i = 0; i < n; i++) if (anyPresent[i] === 0) anyFull[(i / BLOCK) | 0] = 0;
  return { data: d, blocks, anyPresent, anyFull, first, bmin, bmax, full, change: new Map() };
}

/** The change arrays of every series for op and mode (cached on the prepared data). */
function changeArrays(p: Prepared, op: string, percent: boolean): readonly ChangeArrays[] {
  const key = `${op}/${percent ? 'percent' : 'absolute'}`;
  const hit = p.change.get(key);
  if (hit !== undefined) return hit;
  const n = p.data.n;
  const out = p.data.series.map((s): ChangeArrays => {
    const q = new Float64Array(n).fill(NaN);
    const ok = new Uint8Array(n);
    const qmin = new Float64Array(p.blocks).fill(Infinity);
    const qmax = new Float64Array(p.blocks).fill(-Infinity);
    const allOk = new Uint8Array(p.blocks).fill(1);
    for (let i = 0; i < n; i++) {
      const v = s.values[i] ?? NaN;
      const past = s.past === null ? NaN : (s.past[i] ?? NaN);
      const b = (i / BLOCK) | 0;
      let x = NaN;
      if (!Number.isNaN(v) && !Number.isNaN(past) && (op === 'increase' || op === 'decrease')) {
        const d = op === 'decrease' ? past - v : v - past;
        if (!percent) x = d;
        else if (past !== 0) x = (d / Math.abs(past)) * 100;
      }
      if (Number.isNaN(x)) {
        allOk[b] = 0;
        continue;
      }
      q[i] = x;
      ok[i] = 1;
      if (x < (qmin[b] ?? Infinity)) qmin[b] = x;
      if (x > (qmax[b] ?? -Infinity)) qmax[b] = x;
    }
    return { q, ok, qmin, qmax, allOk };
  });
  p.change.set(key, out);
  return out;
}

/** An instance's view of the data: presence, the condition, and a block's uniform condition. */
interface Track {
  present(i: number): boolean;
  cond(i: number): boolean;
  /** The condition on every tick of block b when all are present and it is the same; else null. */
  uniform(b: number): boolean | null;
}

/** The placeholder's track: present while any series is; its value is NaN, so never true. */
function placeholderTrack(p: Prepared): Track {
  const any = p.anyPresent;
  return {
    present: (i) => any[i] === 1,
    cond: () => false,
    uniform: (b) => (p.anyFull[b] === 1 ? false : null),
  };
}

/** Series k's track under rule. */
function seriesTrack(p: Prepared, rule: CoreRule, k: number): Track {
  const v = p.data.series[k]?.values ?? new Float64Array(0);
  const full = p.full[k] ?? new Uint8Array(0);
  const lo = p.bmin[k] ?? new Float64Array(0);
  const hi = p.bmax[k] ?? new Float64Array(0);
  const present = (i: number): boolean => !Number.isNaN(v[i] ?? NaN);
  const c = rule.cond;
  const never: Track = {
    present,
    cond: () => false,
    uniform: (b) => (full[b] === 1 ? false : null),
  };
  if (rule.kind === 'absence') return never;
  const range = (
    f: (x: number) => boolean,
    u: (min: number, max: number) => boolean | null,
  ): Track => ({
    present,
    cond: (i) => f(v[i] ?? NaN),
    uniform: (b) => (full[b] === 1 ? u(lo[b] ?? NaN, hi[b] ?? NaN) : null),
  });
  switch (c.type) {
    case 'threshold': {
      const x = c.value;
      if (c.op === 'above') {
        return range(
          (y) => y > x,
          (mn, mx) => (mn > x ? true : mx <= x ? false : null),
        );
      }
      if (c.op === 'below') {
        return range(
          (y) => y < x,
          (mn, mx) => (mx < x ? true : mn >= x ? false : null),
        );
      }
      return never;
    }
    case 'range': {
      const { low, high } = c;
      // With low > high no value is inside; otherwise a block wholly below, above or inside.
      const outside = (mn: number, mx: number): boolean => low > high || mx < low || mn > high;
      const inside = (mn: number, mx: number): boolean => low <= mn && mx <= high;
      if (c.op === 'inside') {
        return range(
          (y) => low <= y && y <= high,
          (mn, mx) => (outside(mn, mx) ? false : inside(mn, mx) ? true : null),
        );
      }
      if (c.op === 'outside') {
        return range(
          (y) => y < low || y > high,
          (mn, mx) => (outside(mn, mx) ? true : inside(mn, mx) ? false : null),
        );
      }
      return never;
    }
    case 'change': {
      const a = changeArrays(p, c.op, c.percent)[k];
      if (a === undefined) return never;
      const by = c.by;
      return {
        present,
        cond: (i) => a.ok[i] === 1 && (a.q[i] ?? NaN) > by,
        uniform: (b) => {
          if (a.allOk[b] !== 1) return null;
          if ((a.qmin[b] ?? NaN) > by) return true;
          if ((a.qmax[b] ?? NaN) <= by) return false;
          return null;
        },
      };
    }
    default:
      return never;
  }
}

const NO_SERIES: Result = { kind: 'noSeries', value: 0 };
const PLACEHOLDER_VALUE: Result = { kind: 'value', value: NaN };

/** Series k's input at tick i (it exists): its value and past, or noSeries. */
function seriesInput(d: BacktestData, k: number, i: number): Result {
  const s = d.series[k];
  const v = s?.values[i] ?? NaN;
  if (Number.isNaN(v)) return NO_SERIES;
  const past = s?.past?.[i] ?? NaN;
  return Number.isNaN(past) ? { kind: 'value', value: v } : { kind: 'value', value: v, past };
}

/** The first tick index at or after time `at`, and after i. */
function tickAtOrAfter(d: BacktestData, at: number, i: number): number {
  return Math.max(i + 1, Math.ceil((at - d.startMs) / d.stepMs));
}

/** The next tick after i where the instance's data can change its step (§4.3 data events). */
function nextData(tr: Track, i: number, n: number): number {
  if (!tr.present(i)) return i + 1;
  const c = tr.cond(i);
  let j = i + 1;
  while (j < n) {
    if (j % BLOCK === 0) {
      const u = tr.uniform(j / BLOCK);
      if (u !== null) {
        if (u !== c) return j;
        j += BLOCK;
        continue;
      }
    }
    if (!tr.present(j) || tr.cond(j) !== c) return j;
    j++;
  }
  return n;
}

/** The next event after tick i given the state after it (§4.3). */
function nextEvent(
  d: BacktestData,
  tr: Track,
  st: InstanceState,
  i: number,
  rule: CoreRule,
): number {
  if (st.notified !== st.state || st.notifiedFlags !== st.flags || st.notifiedData !== st.data) {
    return i + 1;
  }
  let j = nextData(tr, i, d.n);
  const t = d.startMs + i * d.stepMs;
  const timer = (at: number): void => {
    if (at > t) j = Math.min(j, tickAtOrAfter(d, at, i));
  };
  if (st.activeAt !== 0) timer(st.activeAt + rule.forMs);
  if (st.keepFiringSince !== 0) timer(st.keepFiringSince + rule.keepFiringMs);
  if (st.resolvedAt !== 0) timer(st.resolvedAt + RESOLVED_HOLD_MS);
  if (st.absentSince !== 0) timer(st.absentSince + rule.cond.overMs);
  for (const f of st.flaps) timer(f + FLAP_WINDOW_MS);
  return j;
}

/** One instance from its creation tick, stepped on its events only. */
function runEvents(
  d: BacktestData,
  tr: Track,
  start: number,
  input: (i: number) => Result,
  rule: CoreRule,
): Transition[] {
  const recs: Transition[] = [];
  let st = newInstance();
  let i = start;
  for (;;) {
    const t = d.startMs + i * d.stepMs;
    const [next, r] = step(st, { t, result: input(i), silenced: false, maintenance: false }, rule);
    st = next;
    for (const x of r) recs.push(x);
    const j = nextEvent(d, tr, st, i, rule);
    if (j >= d.n) return recs;
    // Every skipped tick would only have moved lastEval to its own time.
    if (j > i + 1) st = { ...st, lastEval: d.startMs + (j - 1) * d.stepMs };
    i = j;
  }
}

/** The event-driven simulation of `rule` over prepared data (§4.3). */
export function simulate(p: Prepared, rule: CoreRule): Simulation {
  const d = p.data;
  const runs: SimRun[] = [];
  if (d.n > 0 && p.anyPresent[0] === 0) {
    const input = (i: number): Result => (p.anyPresent[i] === 1 ? PLACEHOLDER_VALUE : NO_SERIES);
    runs.push({ series: -1, records: runEvents(d, placeholderTrack(p), 0, input, rule) });
  }
  for (let k = 0; k < d.series.length; k++) {
    const start = p.first[k] ?? -1;
    if (start < 0) continue;
    const input = (i: number): Result => seriesInput(d, k, i);
    runs.push({ series: k, records: runEvents(d, seriesTrack(p, rule, k), start, input, rule) });
  }
  return { runs };
}

/** Every tick's inputs in tick order, each tick's instances in run order (§4.2). */
export function tickInputs(d: BacktestData): SimInput[] {
  const out: SimInput[] = [];
  const created = new Uint8Array(d.series.length);
  let placeholder = false;
  let known = false;
  for (let i = 0; i < d.n; i++) {
    const t = d.startMs + i * d.stepMs;
    const any = d.series.some((s) => !Number.isNaN(s.values[i] ?? NaN));
    if (!any && !known) {
      placeholder = true;
      known = true;
    }
    if (placeholder) out.push({ series: -1, t, result: any ? PLACEHOLDER_VALUE : NO_SERIES });
    for (let k = 0; k < d.series.length; k++) {
      const r = seriesInput(d, k, i);
      if (r.kind === 'value') {
        created[k] = 1;
        known = true;
      }
      if (created[k] === 1) out.push({ series: k, t, result: r });
    }
  }
  return out;
}

/** The reference simulation: every instance stepped on every tick. */
export function simulateNaive(d: BacktestData, rule: CoreRule): Simulation {
  const runs = new Map<number, { st: InstanceState; records: Transition[] }>();
  for (const x of tickInputs(d)) {
    let r = runs.get(x.series);
    if (r === undefined) {
      r = { st: newInstance(), records: [] };
      runs.set(x.series, r);
    }
    const [st, recs] = step(
      r.st,
      { t: x.t, result: x.result, silenced: false, maintenance: false },
      rule,
    );
    r.st = st;
    r.records.push(...recs);
  }
  return {
    runs: [...runs.entries()]
      .sort(([a], [b]) => a - b)
      .map(([series, r]) => ({ series, records: r.records })),
  };
}
