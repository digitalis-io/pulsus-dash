/**
 * The state timeline's key memory (T21-008 (b)): per query context (panel id, expanded query text,
 * variables, window span), the keys and labels the panel has seen, in memory only. Only a complete
 * refresh (`truncated` false and no warnings) can mark a key vanished: every remembered key absent
 * from it is appended with no samples and `vanished: true`, drawn Unknown, "no longer returned",
 * until the key returns or the context resets. An incomplete refresh leaves the memory as it is
 * and appends nothing.
 */
import type { Completeness } from '../data/decode';
import type { Labels, SeriesFrame } from '../data/frames';

/** The most keys remembered: the interim row cap (T21 §7); beyond it nothing new is remembered. */
const MAX_KEYS = 500;

export class VanishedKeys {
  private context: string | null = null;
  private readonly seen = new Map<string, Labels>();

  /** `series` with the vanished keys of `context` appended (none on an incomplete refresh). */
  apply(context: string, series: readonly SeriesFrame[], q: Completeness): readonly SeriesFrame[] {
    if (context !== this.context) {
      this.context = context;
      this.seen.clear();
    }
    if (q.truncated || q.warnings.length > 0) return series;
    const present = new Set<string>();
    for (const s of series) {
      present.add(s.key);
      if (this.seen.has(s.key) || this.seen.size < MAX_KEYS) this.seen.set(s.key, s.labels);
    }
    const gone: SeriesFrame[] = [];
    for (const [key, labels] of this.seen) {
      if (present.has(key)) continue;
      gone.push({
        key,
        labels,
        timestamps: new Float64Array(0),
        values: new Float64Array(0),
        vanished: true,
      });
    }
    return gone.length === 0 ? series : [...series, ...gone];
  }

  /** Series no longer returned in the last result `apply` gave. */
  static count(series: readonly SeriesFrame[]): number {
    let n = 0;
    for (const s of series) if (s.vanished === true) n += 1;
    return n;
  }
}
