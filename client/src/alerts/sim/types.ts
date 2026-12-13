/**
 * The sharded backtest's types (#673 §3.1, §3.2; ALR-011): what one shard of the series computes
 * for a rule, and what the pool publishes once every shard has answered.
 */
import type { Figures } from '../core/figures';
import type { CoreRule } from '../core/types';

/** A rule to simulate: `draft` (the drawer), or `step:<i>` (a promote row). */
export interface SimRule {
  readonly id: string;
  readonly rule: CoreRule;
}

/** A shard's series [from, to); `placeholder` when it also runs the placeholder (shard 0). */
export interface ShardRange {
  readonly from: number;
  readonly to: number;
  readonly placeholder: boolean;
}

/**
 * One shard's records for one rule, by global series index (the placeholder −1): flat triples and
 * pairs so they transfer without copying.
 */
export interface ShardPart {
  /** (series, from, to) triples, in run order then record order. */
  readonly spans: Float64Array;
  /** (series, t) pairs, in run order then record order. */
  readonly markers: Float64Array;
  /** (t, series, activeAfter 0|1) triples, sorted by t, stable in run order. */
  readonly outbox: Float64Array;
  /** The series stepped this run; the rest were reused from the cache. */
  readonly simulated: number;
}

/** What the pool publishes: every rule's figures, and the rule each was computed for. */
export interface SimResult {
  readonly seq: number;
  /** Rule id → `ruleKey` of the rule it was computed for. */
  readonly keys: ReadonlyMap<string, string>;
  readonly figures: ReadonlyMap<string, Figures>;
  /** From the run's post to the merge, ms. */
  readonly ms: number;
}

/** JSON with object keys sorted (NaN and ±Infinity as null, as JSON writes them). */
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return v === undefined ? 'null' : JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}

/** The core rule's canonical JSON (its threshold included): what a result was computed for. */
export function ruleKey(r: CoreRule): string {
  return canonical(r);
}
