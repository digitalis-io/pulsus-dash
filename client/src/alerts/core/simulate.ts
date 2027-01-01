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
import {
  FLAP_THRESHOLD,
  FLAP_WINDOW_MS,
  RESOLVED_HOLD_MS,
  flapCount,
  newInstance,
  step,
  toldData,
  toldUnseen,
} from './step';
import type { ShardRange } from '../sim/types';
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
  /** Ticks before the window, read only by burn windows (#684 §3.2); absent is 0. */
  readonly lead?: number;
  /** The query counts log lines: without a sample a series is certainly 0 (`CoreRule.counts`). */
  readonly counts?: true;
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

const NO_BLOCKS = new Float64Array(0);

/** The block size of the edge search. */
const BLOCK = 64;

/** A change condition's compared quantity per tick, and where it is defined. */
interface ChangeArrays {
  /** Go's `holds` arithmetic: d, or d / |past| × 100 in percent mode. */
  readonly q: Float64Array;
  /** 1: `q` decides. Else the condition is false for a new alert; 0: one that fired may be held or go on (`unknown`, `fromNothing`). */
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
  /** The series summarised: [from, to) (all of them unless a shard's). */
  readonly from: number;
  readonly to: number;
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

/** `ok` of a tick whose change has no size and isn't met, for any alert. */
const KNOWN_FALSE = 2;

/** A series outside a shard has no blocks. */
const NO_FULL = new Uint8Array(0);

/**
 * The data's block summaries (O(series × ticks)); with `range`, of its series only (a shard,
 * #673 §3.1): the others have none and no first tick, and the presence is the range's (shard 0
 * takes every shard's through `withPresence`).
 */
export function prepare(d: BacktestData, range?: ShardRange): Prepared {
  const n = d.n;
  const blocks = Math.ceil(n / BLOCK);
  const from = range?.from ?? 0;
  const to = range?.to ?? d.series.length;
  const anyPresent = new Uint8Array(n);
  const first = new Int32Array(d.series.length).fill(-1);
  const bmin: Float64Array[] = [];
  const bmax: Float64Array[] = [];
  const full: Uint8Array[] = [];
  d.series.forEach((s, k) => {
    if (k < from || k >= to) {
      bmin.push(NO_BLOCKS);
      bmax.push(NO_BLOCKS);
      full.push(NO_FULL);
      return;
    }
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
  return {
    data: d,
    blocks,
    from,
    to,
    anyPresent,
    anyFull: fullBlocks(anyPresent, blocks),
    first,
    bmin,
    bmax,
    full,
    change: new Map(),
  };
}

/** Per block: 1 when every tick has a point of some series. */
function fullBlocks(anyPresent: Uint8Array, blocks: number): Uint8Array {
  const anyFull = new Uint8Array(blocks).fill(1);
  for (let i = 0; i < anyPresent.length; i++) if (anyPresent[i] === 0) anyFull[(i / BLOCK) | 0] = 0;
  return anyFull;
}

/**
 * `p` with the presence of every series, `any` (the OR of every shard's): what the placeholder
 * steps on, so shard 0 runs it as the whole data would (#673 §4.1).
 */
export function withPresence(p: Prepared, any: Uint8Array): Prepared {
  return { ...p, anyPresent: any, anyFull: fullBlocks(any, p.blocks) };
}

/** The change arrays of every series for op and mode (cached on the prepared data). */
function changeArrays(p: Prepared, op: string, percent: boolean): readonly ChangeArrays[] {
  const key = `${op}/${percent ? 'percent' : 'absolute'}`;
  const hit = p.change.get(key);
  if (hit !== undefined) return hit;
  const n = p.data.n;
  const out = p.data.series.map((s, k): ChangeArrays => {
    if (k < p.from || k >= p.to) return NO_CHANGE;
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
        // Inf since Inf, and up from 0 or ±Inf, are decided by whether the alert fired (ok 0).
        if (Number.isNaN(x) && d <= 0) ok[i] = KNOWN_FALSE;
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

/** A series outside a shard has no change arrays. */
const NO_CHANGE: ChangeArrays = {
  q: NO_BLOCKS,
  ok: new Uint8Array(0),
  qmin: NO_BLOCKS,
  qmax: NO_BLOCKS,
  allOk: new Uint8Array(0),
};

/** How a track decides its condition on a present tick. */
const MODE = {
  never: 0,
  above: 1,
  below: 2,
  inside: 3,
  outside: 4,
  change: 5,
} as const;
type Mode = (typeof MODE)[keyof typeof MODE];

/**
 * An instance's view of the data: where it is present (`values` not NaN, or for the placeholder
 * `any`), its condition (`mode` with `x`, `lo`, `hi`, or the change arrays) and the block
 * summaries the edge search skips with.
 */
interface Track {
  /** The series' values; null for the placeholder (present while any series is). */
  readonly values: Float64Array | null;
  readonly any: Uint8Array;
  /** Per block: every tick present. */
  readonly full: Uint8Array;
  readonly bmin: Float64Array;
  readonly bmax: Float64Array;
  readonly mode: Mode;
  /** The threshold value or the change's `by`; the range's low and high. */
  readonly x: number;
  readonly lo: number;
  readonly hi: number;
  readonly change: ChangeArrays | null;
}

/** The placeholder's track: present while any series is; its value is NaN, so never true. */
function placeholderTrack(p: Prepared): Track {
  return {
    values: null,
    any: p.anyPresent,
    full: p.anyFull,
    bmin: NO_BLOCKS,
    bmax: NO_BLOCKS,
    mode: MODE.never,
    x: 0,
    lo: 0,
    hi: 0,
    change: null,
  };
}

/** Series k's track under rule. */
function seriesTrack(p: Prepared, rule: CoreRule, k: number): Track {
  const c = rule.cond;
  let mode: Mode = MODE.never;
  let change: ChangeArrays | null = null;
  if (rule.kind === 'threshold') {
    switch (c.type) {
      case 'threshold':
        if (c.op === 'above') mode = MODE.above;
        else if (c.op === 'below') mode = MODE.below;
        break;
      case 'range':
        if (c.op === 'inside') mode = MODE.inside;
        else if (c.op === 'outside') mode = MODE.outside;
        break;
      case 'change':
        change = changeArrays(p, c.op, c.percent)[k] ?? null;
        if (change !== null) mode = MODE.change;
        break;
      default:
    }
  } else if (rule.kind === 'sloBurn' && c.type === 'sloBurn') {
    // The data is burnData's scores: above 1 holds (T16-041).
    mode = MODE.above;
  }
  return {
    values: p.data.series[k]?.values ?? new Float64Array(0),
    any: p.anyPresent,
    full: p.full[k] ?? new Uint8Array(0),
    bmin: p.bmin[k] ?? NO_BLOCKS,
    bmax: p.bmax[k] ?? NO_BLOCKS,
    mode,
    x: mode === MODE.change ? c.by : c.type === 'sloBurn' ? 1 : c.value,
    lo: c.low,
    hi: c.high,
    change,
  };
}

/** The condition of a value under a value mode (never and change: false). */
function holdsValue(tr: Track, y: number): boolean {
  switch (tr.mode) {
    case MODE.above:
      return y > tr.x;
    case MODE.below:
      return y < tr.x;
    case MODE.inside:
      return tr.lo <= y && y <= tr.hi;
    case MODE.outside:
      return y < tr.lo || y > tr.hi;
    default:
      return false;
  }
}

/** Whether the track is present at tick i. */
function presentAt(tr: Track, i: number): boolean {
  const v = tr.values;
  if (v === null) return tr.any[i] === 1;
  const y = v[i] ?? NaN;
  return y === y;
}

/** The condition at a present tick i. */
function condAt(tr: Track, i: number): boolean {
  const ch = tr.change;
  if (ch !== null) return ch.ok[i] === 1 && (ch.q[i] ?? NaN) > tr.x;
  const v = tr.values;
  return v !== null && holdsValue(tr, v[i] ?? NaN);
}

/** Whether a present tick i is another for an alert that fired than for the others (`unknown`, `fromNothing`). */
function muteAt(tr: Track, i: number): boolean {
  return tr.change !== null && tr.change.ok[i] === 0;
}

/**
 * The condition on every tick of block b when all are present and it is the same; else null. A
 * range with low > high has no value inside.
 */
function uniformAt(tr: Track, b: number): boolean | null {
  if (tr.full[b] !== 1) return null;
  const mn = tr.bmin[b] ?? NaN;
  const mx = tr.bmax[b] ?? NaN;
  const { x, lo, hi } = tr;
  switch (tr.mode) {
    case MODE.above:
      return mn > x ? true : mx <= x ? false : null;
    case MODE.below:
      return mx < x ? true : mn >= x ? false : null;
    case MODE.inside:
      return lo > hi || mx < lo || mn > hi ? false : lo <= mn && mx <= hi ? true : null;
    case MODE.outside:
      return lo > hi || mx < lo || mn > hi ? true : lo <= mn && mx <= hi ? false : null;
    case MODE.change: {
      const ch = tr.change;
      if (ch === null || ch.allOk[b] !== 1) return null;
      if ((ch.qmin[b] ?? NaN) > x) return true;
      if ((ch.qmax[b] ?? NaN) <= x) return false;
      return null;
    }
    default:
      return false;
  }
}

const NO_SERIES: Result = { kind: 'noSeries', value: 0 };
const PLACEHOLDER_VALUE: Result = { kind: 'value', value: NaN };

/** The rule as the data's query makes it (`BacktestData.counts`). */
const ruleFor = (d: BacktestData, rule: CoreRule): CoreRule =>
  d.counts === true ? { ...rule, counts: true } : rule;

/** Series k's input at tick i (it exists): its value, or noSeries, and its past. */
function seriesInput(d: BacktestData, k: number, i: number): Result {
  const s = d.series[k];
  const v = s?.values[i] ?? NaN;
  const past = s?.past?.[i] ?? NaN;
  if (Number.isNaN(v)) return Number.isNaN(past) ? NO_SERIES : { ...NO_SERIES, past };
  return Number.isNaN(past) ? { kind: 'value', value: v } : { kind: 'value', value: v, past };
}

/** The first tick index at or after time `at`, and after i. */
function tickAtOrAfter(d: BacktestData, at: number, i: number): number {
  return Math.max(i + 1, Math.ceil((at - d.startMs) / d.stepMs));
}

/** The next tick after i where the instance's data can change its step (§4.3 data events). */
function nextData(tr: Track, i: number, n: number): number {
  if (!presentAt(tr, i) || muteAt(tr, i)) return i + 1;
  const c = condAt(tr, i);
  const v = tr.values;
  let j = i + 1;
  if (v !== null && tr.change === null && tr.mode !== MODE.never) {
    // A value mode: the comparisons inline. A whole block is skipped when every tick is present
    // and its minimum and maximum lie on the side of the condition c already has (as uniformAt).
    const { mode, x, lo, hi, full, bmin, bmax } = tr;
    while (j < n) {
      if ((j & (BLOCK - 1)) === 0) {
        const b = j / BLOCK;
        if (full[b] === 1) {
          const mn = bmin[b] ?? NaN;
          const mx = bmax[b] ?? NaN;
          let u: boolean | null;
          if (mode === MODE.above) u = mn > x ? true : mx <= x ? false : null;
          else if (mode === MODE.below) u = mx < x ? true : mn >= x ? false : null;
          else {
            const out = lo > hi || mx < lo || mn > hi;
            const ins = !out && lo <= mn && mx <= hi;
            u =
              mode === MODE.inside
                ? out
                  ? false
                  : ins
                    ? true
                    : null
                : out
                  ? true
                  : ins
                    ? false
                    : null;
          }
          if (u !== null) {
            if (u !== c) return j;
            j += BLOCK;
            continue;
          }
        }
      }
      const y = v[j] ?? NaN;
      if (y !== y) return j;
      const h =
        mode === MODE.above
          ? y > x
          : mode === MODE.below
            ? y < x
            : mode === MODE.inside
              ? lo <= y && y <= hi
              : y < lo || y > hi;
      if (h !== c) return j;
      j++;
    }
    return n;
  }
  while (j < n) {
    if ((j & (BLOCK - 1)) === 0) {
      const u = uniformAt(tr, j / BLOCK);
      if (u !== null) {
        if (u !== c) return j;
        j += BLOCK;
        continue;
      }
    }
    if (!presentAt(tr, j) || muteAt(tr, j) || condAt(tr, j) !== c) return j;
    j++;
  }
  return n;
}

/** The first tick after i at or after time `at`; `j` when that is later. */
function timerAt(d: BacktestData, at: number, t: number, i: number, j: number): number {
  return at > t ? Math.min(j, tickAtOrAfter(d, at, i)) : j;
}

/**
 * The next event after tick i given the state after it (§4.3). A timer counts only in the state
 * it can change: for while pending, keep firing while firing, the hold while resolved. Flaps age
 * out of the window only by time; the flag changes only when the count falls below the
 * threshold, so only that flap's expiry is an event.
 */
function nextEvent(
  d: BacktestData,
  data: number,
  st: InstanceState,
  i: number,
  rule: CoreRule,
): number {
  if (
    st.notified !== st.state ||
    st.notifiedFlags !== st.flags ||
    st.notifiedData !== toldData(st) ||
    st.notifiedUnseen !== toldUnseen(st)
  ) {
    return i + 1;
  }
  let j = data;
  const t = d.startMs + i * d.stepMs;
  switch (st.state) {
    case 'pending':
      if (st.activeAt !== 0) j = timerAt(d, st.activeAt + rule.forMs, t, i, j);
      break;
    case 'firing':
      if (st.keepFiringSince !== 0) j = timerAt(d, st.keepFiringSince + rule.keepFiringMs, t, i, j);
      break;
    case 'resolved':
      if (st.resolvedAt !== 0) j = timerAt(d, st.resolvedAt + RESOLVED_HOLD_MS, t, i, j);
      break;
    default:
  }
  if (st.absentSince !== 0) j = timerAt(d, st.absentSince + rule.cond.overMs, t, i, j);
  const flaps = st.flaps;
  const sixth = flaps[flaps.length - FLAP_THRESHOLD];
  // Fewer than FLAP_THRESHOLD flaps in the window when the sixth newest has left it.
  const live = sixth !== undefined && sixth > t - FLAP_WINDOW_MS ? flapCount(flaps, t) : 0;
  if (live >= FLAP_THRESHOLD) {
    // The in-window flaps are the newest `live`; the count falls below the threshold when the
    // (live − threshold + 1)th oldest of them leaves the window.
    const f = st.flaps[st.flaps.length - live + (live - FLAP_THRESHOLD)];
    if (f !== undefined) j = timerAt(d, f + FLAP_WINDOW_MS, t, i, j);
  }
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
  // The next data event, kept until it is reached: no presence change or edge lies before it, so
  // a timer event in between finds the same one.
  let data = -1;
  for (;;) {
    const t = d.startMs + i * d.stepMs;
    const [next, r] = step(st, { t, result: input(i), silenced: false, maintenance: false }, rule);
    st = next;
    for (const x of r) recs.push(x);
    if (i >= data) data = nextData(tr, i, d.n);
    const j = nextEvent(d, data, st, i, rule);
    if (j >= d.n) return recs;
    // Every skipped tick would only have moved lastEval to its own time. The state is step's new
    // object (a tick after lastEval always makes one), so it is ours to set.
    if (j > i + 1) (st as { lastEval: number }).lastEval = d.startMs + (j - 1) * d.stepMs;
    i = j;
  }
}

/** The placeholder's records, or null when the data has no placeholder (a series at tick 0). */
export function simulatePlaceholder(p: Prepared, rule: CoreRule): Transition[] | null {
  const d = p.data;
  if (d.n === 0 || p.anyPresent[0] !== 0) return null;
  const input = (i: number): Result => (p.anyPresent[i] === 1 ? PLACEHOLDER_VALUE : NO_SERIES);
  return runEvents(d, placeholderTrack(p), 0, input, rule);
}

/** Series k's records, or null when it never has a point (no instance). */
export function simulateSeries(p: Prepared, rule: CoreRule, k: number): Transition[] | null {
  const start = p.first[k] ?? -1;
  if (start < 0) return null;
  const d = p.data;
  const input = (i: number): Result => seriesInput(d, k, i);
  return runEvents(d, seriesTrack(p, rule, k), start, input, ruleFor(d, rule));
}

/** The event-driven simulation of `rule` over prepared data (§4.3). */
export function simulate(p: Prepared, rule: CoreRule): Simulation {
  const runs: SimRun[] = [];
  const ph = simulatePlaceholder(p, rule);
  if (ph !== null) runs.push({ series: -1, records: ph });
  for (let k = 0; k < p.data.series.length; k++) {
    const records = simulateSeries(p, rule, k);
    if (records !== null) runs.push({ series: k, records });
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
      ruleFor(d, rule),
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
