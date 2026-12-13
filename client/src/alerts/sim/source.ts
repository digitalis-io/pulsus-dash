/**
 * A shard's data for each rule (#684 §4.4; ALR-011, T16-041): the joined series with their burn
 * lead, held once, and what each rule simulates over.
 *
 * Every rule's figures are of the window (`windowOf`: the lead's ticks dropped, as views). A
 * threshold, range, change or absence rule simulates the window's raw values, prepared once. An
 * SLO burn rule simulates its burn scores (`burnData`: the lead feeds the windows): scored once
 * per policy (objective and windows) into one set of score buffers per series, reused by every
 * later policy, and prepared again; a run of the same policy reuses both.
 *
 * The placeholder is present where any series is (#673 §4.1): for the raw values where some value
 * is not NaN, for burn scores where some value is finite (an infinite ratio scores no data). Shard
 * 0 takes both of every shard's (`setPresence`); the main thread's one shard has them already.
 */
import { burnData, windowOf } from '../core/burn';
import { prepare, withPresence, type BacktestData, type Prepared } from '../core/simulate';
import type { Condition, CoreRule } from '../core/types';
import type { ShardRange } from './types';

const finite = (x: number): boolean => x === x && x !== Infinity && x !== -Infinity;

/** The policy a burn condition scores by: equal policies give equal scores. */
const policyOf = (c: Condition): string =>
  JSON.stringify([
    c.budgetQ ?? 0,
    (c.windows ?? []).map((w) => [w.longTicks, w.shortTicks, w.factorQ]),
  ]);

export class ShardSource {
  /** The window: the lead's ticks dropped (views of the data's arrays). */
  readonly window: BacktestData;
  /** Per window tick: 1 when some series of the range has a value (not NaN). */
  readonly present: Uint8Array;
  /** Per window tick: 1 when some series of the range has a finite value. */
  readonly finite: Uint8Array;
  private raw: Prepared;
  private anyFinite: Uint8Array | null = null;
  /** By global series index; undefined outside the range. */
  private readonly scores: (Float64Array | undefined)[] = [];
  private policy: string | null = null;
  private burn: Prepared | null = null;

  constructor(
    readonly data: BacktestData,
    readonly range: ShardRange,
  ) {
    this.window = windowOf(data);
    this.raw = prepare(this.window, range);
    this.present = this.raw.anyPresent;
    const n = this.window.n;
    const fin = new Uint8Array(n);
    for (let k = range.from; k < range.to; k++) {
      const v = this.window.series[k]?.values;
      if (v === undefined) continue;
      for (let i = 0; i < n; i++) if (finite(v[i] ?? NaN)) fin[i] = 1;
    }
    this.finite = fin;
  }

  /** Shard 0's presence: `any` and `anyFinite` are the OR of every shard's. */
  setPresence(any: Uint8Array, anyFinite: Uint8Array): void {
    this.raw = withPresence(this.raw, any);
    this.anyFinite = anyFinite;
    if (this.burn !== null) this.burn = withPresence(this.burn, anyFinite);
  }

  /** What `rule` simulates over: its burn scores for an SLO burn rule, else the raw window. */
  preparedFor(rule: CoreRule): Prepared {
    if (rule.kind !== 'sloBurn' || rule.cond.type !== 'sloBurn') return this.raw;
    const policy = policyOf(rule.cond);
    if (this.burn === null || this.policy !== policy) {
      const scored = prepare(burnData(this.data, rule.cond, this.range, this.scores), this.range);
      this.burn = this.anyFinite === null ? scored : withPresence(scored, this.anyFinite);
      this.policy = policy;
    }
    return this.burn;
  }

  /** The range's score buffers, in series order (none before the first burn rule). */
  get scoreBuffers(): readonly Float64Array[] {
    return this.scores.filter((b): b is Float64Array => b !== undefined);
  }
}
