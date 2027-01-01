/** Which rows of the list need a look (T23-047): many failures, or far slower than a day before. */
import type { Groups, TraceValue } from '../../../api/traces';

type Group = Groups['rows'][number];

export interface ListRow {
  readonly key: string;
  /** Null: the steps don't have the attribute. */
  readonly value: TraceValue | null;
  readonly count: number;
  /** 0 to 1. */
  readonly failed: number;
  readonly p95: number | null;
  /** How many times the usual the 95th percentile is; null where nobody can say. */
  readonly times: number | null;
  readonly why: 'failed' | 'slow' | null;
  readonly line: readonly number[];
}

/** Fewer steps say little. */
const LEAST = 100;
const FAILED = 0.05;
const TWICE = 2;
export const SLOWER = 1.5;

const keyOf = (g: Group): string => {
  const v = g.values[0] ?? null;
  return v === null ? '' : `${v.type} ${v.value}`;
};
const share = (g: Pick<Group, 'count' | 'failed'>): number =>
  g.count === 0 ? 0 : g.failed / g.count;

/** `before`: the same length of time a day before; null while it isn't known, or where there was none. */
export function listOf(
  rows: readonly Group[],
  before: readonly Group[] | null,
): { readonly look: readonly ListRow[]; readonly rest: readonly ListRow[] } {
  const usual = new Map((before ?? []).map((g) => [keyOf(g), g]));
  const all = rows.map((g): ListRow & { readonly weight: number } => {
    const key = keyOf(g);
    const own = usual.get(key);
    // Few steps say as little of the day before as of this one.
    const was = (own?.count ?? 0) >= LEAST ? own : undefined;
    const enough = g.count >= LEAST;
    const failed = share(g);
    const p95 = g.p95_ns ?? null;
    const wasP95 = was?.p95_ns ?? null;
    const times = enough && p95 !== null && wasP95 !== null && wasP95 > 0 ? p95 / wasP95 : null;
    const fails =
      enough && failed > FAILED && failed >= TWICE * (was === undefined ? 0 : share(was));
    const why = fails ? 'failed' : times !== null && times > SLOWER ? 'slow' : null;
    // Failures first, then by how much slower.
    const weight = why === 'failed' ? 1e6 * (1 + failed) : (times ?? 0);
    const value = g.values[0] ?? null;
    return { key, value, count: g.count, failed, p95, times, why, line: g.line ?? [], weight };
  });
  const by = (f: (r: (typeof all)[number]) => number) => (a: (typeof all)[number], b: typeof a) =>
    f(b) - f(a) || (a.key < b.key ? -1 : 1);
  return {
    look: all.filter((r) => r.why !== null).sort(by((r) => r.weight)),
    rest: all.filter((r) => r.why === null).sort(by((r) => r.count)),
  };
}
