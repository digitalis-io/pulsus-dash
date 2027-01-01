/**
 * One shard of the backtest (#673 §3.1; ALR-011, T16 §4.5 step 2): the rule simulated over a
 * contiguous range of the series (shard 0 also runs the placeholder), reduced to what the figures
 * read, and the merge of every shard's part into the figures of the whole data. Pure: the shard
 * workers and the main thread (at or below `MAIN_THREAD_SAMPLES`) run the same code.
 *
 * Reuse: a shard keeps, per rule id, the last rule and each instance's records. A rule that
 * differs from it only in a threshold bound (`value`, `low`, `high`) re-steps only the series
 * that have a value in the moved interval [min, max] of the old and the new bound (a block whose
 * least and greatest values straddle it): the condition of every other point is the same under
 * both, so its records are. The placeholder's value is NaN, never holding, so it is always reused
 * then. Any other change re-steps everything. `mergeFigures(parts)` deep-equals the figures of
 * one whole simulation (`unit:shard parity`).
 */
import {
  activity,
  figuresOf,
  pagesOf,
  type Figures,
  type FiguresContext,
  type Span,
} from '../core/figures';
import {
  simulatePlaceholder,
  simulateSeries,
  type BacktestData,
  type Prepared,
} from '../core/simulate';
import type { CoreRule, Transition } from '../core/types';
import { ruleKey, type ShardPart, type ShardRange, type SimRule } from './types';

/** One instance's part: flat (series, from, to), (series, t) and (t, series, active) tuples. */
interface Piece {
  readonly spans: readonly number[];
  readonly markers: readonly number[];
  readonly outbox: readonly number[];
}

interface Entry {
  readonly rule: CoreRule;
  readonly key: string;
  /** By series index; the placeholder −1. */
  readonly pieces: ReadonlyMap<number, Piece>;
}

/** A shard's last rule and pieces per rule id. */
export class ShardCache {
  readonly entries = new Map<string, Entry>();
}

const EMPTY: Piece = { spans: [], markers: [], outbox: [] };

/** An instance's records reduced to what the figures read (as `figures` reads a run). */
function pieceOf(records: readonly Transition[] | null, series: number, d: BacktestData): Piece {
  if (records === null) return EMPTY;
  const windowEnd = d.startMs + d.n * d.stepMs;
  const spans: number[] = [];
  const markers: number[] = [];
  const outbox: number[] = [];
  let open: number | null = null;
  for (const r of records) {
    if (r.outbox) outbox.push(r.t, series, activity(r));
    if (!r.history || r.from === r.to) continue;
    if (r.to === 'firing') {
      markers.push(series, r.t);
      open = r.t;
    } else if (r.from === 'firing' && open !== null) {
      spans.push(series, Math.max(open, d.startMs), Math.min(r.t, windowEnd));
      open = null;
    }
  }
  if (open !== null) spans.push(series, Math.max(open, d.startMs), windowEnd);
  return { spans, markers, outbox };
}

/** The rule with its threshold bounds zeroed: equal for two rules that differ only in them. */
const withoutBounds = (r: CoreRule): string =>
  ruleKey({ ...r, cond: { ...r.cond, value: 0, low: 0, high: 0 } });

/** The intervals the bounds moved over from `a` to `b`, or null when anything else changed. */
function movedBounds(a: CoreRule, b: CoreRule): [number, number][] | null {
  if (withoutBounds(a) !== withoutBounds(b)) return null;
  const out: [number, number][] = [];
  for (const k of ['value', 'low', 'high'] as const) {
    const x = a.cond[k];
    const y = b.cond[k];
    if (x === y) continue;
    if (Number.isNaN(x) || Number.isNaN(y)) return null;
    out.push([Math.min(x, y), Math.max(x, y)]);
  }
  return out;
}

/**
 * Whether series k has a value in [lo, hi]: some block's least ≤ hi and greatest ≥ lo. Of a count of
 * log lines 0 is a value of every series (`BacktestData.counts`).
 */
function touches(p: Prepared, k: number, lo: number, hi: number): boolean {
  if (p.data.counts === true && lo <= 0 && hi >= 0) return true;
  const mn = p.bmin[k];
  const mx = p.bmax[k];
  if (mn === undefined || mx === undefined) return true;
  for (let b = 0; b < mn.length; b++) {
    if ((mn[b] ?? Infinity) <= hi && (mx[b] ?? -Infinity) >= lo) return true;
  }
  return false;
}

/** The pieces' outbox triples, sorted by time and stable in piece order. */
function sortedOutbox(pieces: readonly Piece[]): Float64Array {
  let total = 0;
  for (const pc of pieces) total += pc.outbox.length;
  const flat = new Float64Array(total);
  let at = 0;
  for (const pc of pieces) {
    flat.set(pc.outbox, at);
    at += pc.outbox.length;
  }
  const n = total / 3;
  const order = Array.from({ length: n }, (_, i) => i);
  // Array.prototype.sort is stable: equal times keep their piece (run) order.
  order.sort((a, b) => (flat[a * 3] ?? 0) - (flat[b * 3] ?? 0));
  const out = new Float64Array(total);
  order.forEach((i, j) => {
    out[j * 3] = flat[i * 3] ?? 0;
    out[j * 3 + 1] = flat[i * 3 + 1] ?? 0;
    out[j * 3 + 2] = flat[i * 3 + 2] ?? 0;
  });
  return out;
}

/** The shard's part of `rule` over its series [r.from, r.to) (and the placeholder in shard 0). */
export function simulateShard(
  p: Prepared,
  rule: SimRule,
  r: ShardRange,
  cache: ShardCache,
): ShardPart {
  const d = p.data;
  const key = ruleKey(rule.rule);
  const prev = cache.entries.get(rule.id);
  let moved: [number, number][] | null = null;
  if (prev !== undefined) moved = prev.key === key ? [] : movedBounds(prev.rule, rule.rule);
  const reused = (k: number): Piece | undefined => {
    if (prev === undefined || moved === null) return undefined;
    const pc = prev.pieces.get(k);
    if (pc === undefined) return undefined;
    if (k < 0) return pc;
    return moved.some(([lo, hi]) => touches(p, k, lo, hi)) ? undefined : pc;
  };
  const pieces = new Map<number, Piece>();
  const order: Piece[] = [];
  let simulated = 0;
  if (r.placeholder) {
    const pc = reused(-1) ?? pieceOf(simulatePlaceholder(p, rule.rule), -1, d);
    pieces.set(-1, pc);
    order.push(pc);
  }
  for (let k = r.from; k < r.to; k++) {
    let pc = reused(k);
    if (pc === undefined) {
      pc = pieceOf(simulateSeries(p, rule.rule, k), k, d);
      simulated++;
    }
    pieces.set(k, pc);
    order.push(pc);
  }
  cache.entries.set(rule.id, { rule: rule.rule, key, pieces });
  return {
    spans: Float64Array.from(order.flatMap((pc) => pc.spans)),
    markers: Float64Array.from(order.flatMap((pc) => pc.markers)),
    outbox: sortedOutbox(order),
    simulated,
  };
}

/**
 * The figures of every shard's part (shards 0..k−1 in order): spans and markers concatenate, and
 * the outbox records merge by (time, shard) into the whole data's tick and run order.
 */
export function mergeFigures(
  parts: readonly ShardPart[],
  d: BacktestData,
  ctx: FiguresContext,
): Figures {
  const markers: { series: number; t: number }[] = [];
  const spans: Span[] = [];
  for (const part of parts) {
    const m = part.markers;
    for (let i = 0; i + 1 < m.length; i += 2) markers.push({ series: m[i] ?? 0, t: m[i + 1] ?? 0 });
    const s = part.spans;
    for (let i = 0; i + 2 < s.length; i += 3) {
      spans.push({ series: s[i] ?? 0, from: s[i + 1] ?? 0, to: s[i + 2] ?? 0 });
    }
  }
  const windowEnd = d.startMs + d.n * d.stepMs;
  const placeholderGroups = d.series.length;
  return figuresOf(markers, spans, d, ctx, (routing) => {
    let total = 0;
    for (const part of parts) total += part.outbox.length / 3;
    const t = new Float64Array(total);
    const member = new Int32Array(total);
    const active = new Uint8Array(total);
    const at = parts.map(() => 0);
    for (let e = 0; e < total; e++) {
      // The earliest head; the lowest shard on a tie.
      let best = -1;
      let bestT = Infinity;
      parts.forEach((part, i) => {
        const j = at[i] ?? 0;
        if (j >= part.outbox.length) return;
        const x = part.outbox[j] ?? Infinity;
        if (x < bestT) {
          bestT = x;
          best = i;
        }
      });
      const part = parts[best];
      const j = at[best] ?? 0;
      if (part === undefined) break;
      t[e] = bestT;
      // Members are the series + 1 (the placeholder 0): unique per instance.
      member[e] = (part.outbox[j + 1] ?? 0) + 1;
      active[e] = part.outbox[j + 2] ?? 0;
      at[best] = j + 3;
    }
    const groupsOf = (m: number): readonly number[] =>
      routing.seriesGroups[m === 0 ? placeholderGroups : m - 1] ?? [];
    return pagesOf({ t, member, active }, groupsOf, routing, windowEnd);
  });
}
