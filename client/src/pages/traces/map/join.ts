/**
 * What joins the boxes of a map that has over 60 (T23-047): another attribute, and its value for each box. It is kept while the
 * question is the same, so that a refresh, or a read that fails, doesn't join them by something else; only new boxes are asked for.
 */
import type { Calls, Groups, Splits, TraceAttribute, TraceValue } from '../../../api/traces';
import { conditionText } from '../../../traces/query/edit';
import { MOST_BOXES, secondBy, secondOf, textOf, type Second } from './fold';

/** So many values fit into the numbers of one answer, and so long a query into a read of the source (bytes as they are sent). */
const EACH = 200;
const LONGEST = 6000;
/** An answer has room for so many groups, those with the most steps: what isn't there may be in the rest. */
const ROWS = 500;
/** So often values without room are asked for again. */
const TRIES = 5;

export interface JoinReads {
  readonly splits: () => Promise<Splits>;
  readonly groups: (query: string, by: readonly TraceAttribute[]) => Promise<Groups>;
}

/** The queries for the steps with these values, and the values of each. */
export function asksFor(
  by: TraceAttribute,
  values: readonly TraceValue[],
): { readonly query: string; readonly values: readonly TraceValue[] }[] {
  const text = (of: readonly TraceValue[]): string =>
    `{ ${conditionText({ kind: 'is', field: by, not: false, values: of }) ?? ''} }`;
  const out: TraceValue[][] = [];
  let long = 0;
  for (const v of values) {
    const own = encodeURIComponent(text([v])).length;
    const last = out.at(-1);
    if (last === undefined || last.length >= EACH || long + own > LONGEST) {
      out.push([v]);
      long = own;
    } else {
      last.push(v);
      long += own;
    }
  }
  return out.map((of) => ({ query: text(of), values: of }));
}

export class Joined {
  /** Undefined: not known yet; null: nothing joins them well. */
  #other: TraceAttribute | null | undefined;
  readonly #of = new Map<string, TraceValue | null>();
  readonly #asked = new Set<string>();

  /** For the boxes of an answer; null: nothing is joined, or nothing but the distance joins them. */
  async read(
    by: TraceAttribute,
    nodes: Calls['nodes'],
    reads: JoinReads,
    signal: AbortSignal,
  ): Promise<Second | null> {
    if (nodes.length <= MOST_BOXES) return null;
    const values = nodes.flatMap((n) => (n.recorded && n.value !== null ? [n.value] : []));
    /** Undefined: it failed. */
    /** Nor does a count that stopped early tell where most steps of a value are. */
    const rowsOf = async (
      query: string,
      of: TraceAttribute,
    ): Promise<Groups['rows'] | undefined> => {
      const g = await got(() => reads.groups(query, [by, of]));
      return g?.stopped === false ? g.rows : undefined;
    };
    const got = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (e) {
        if (signal.aborted) throw e;
        return undefined;
      }
    };
    if (this.#other === undefined) {
      const splits = await got(reads.splits);
      if (splits !== undefined) this.#other = secondBy(splits.items, by, values.length);
    }
    const other = this.#other;
    if (other === null) return null;
    if (other === undefined) return { by: null, of: new Map(), failed: true };
    const put = (rows: Groups['rows']): void => {
      for (const [k, v] of secondOf(rows)) {
        this.#of.set(k, v);
        this.#asked.add(k);
      }
    };
    const missing = () => values.filter((v) => !this.#asked.has(textOf(v)));
    // Mostly one read tells them all. It is refused where there are many more than on this map: then they are asked for by name.
    if (this.#asked.size === 0) put((await rowsOf('{ }', other)) ?? []);
    let failed = false;
    await Promise.all(
      asksFor(by, missing()).map(async (a) => {
        let left = a.values;
        for (let n = 0; n < TRIES && left.length > 0; n++) {
          const query = asksFor(by, left)[0]?.query ?? a.query;
          const rows = await rowsOf(query, other);
          if (rows === undefined) break;
          put(rows);
          // With room for more, the others have no steps.
          if (rows.length < ROWS) for (const v of left) this.#asked.add(textOf(v));
          left = left.filter((v) => !this.#asked.has(textOf(v)));
        }
        if (left.length > 0) failed = true;
      }),
    );
    return { by: other, of: new Map(this.#of), failed };
  }
}
