/** Changing a saved query (SRF-083): never over what somebody else has made of it in the meantime. */
import {
  currentOf,
  type SavedQueriesApi,
  type SavedQuery,
  type SavedQueryArea,
  type SavedQueryChange,
  type SavedQuerySpec,
} from '../../api/savedQueries';
import { isSameSpec } from './spec';

/** All that is asked for. */
export interface Asked {
  readonly title: string;
  readonly area: SavedQueryArea;
  readonly spec: SavedQuerySpec;
}

/** Whether `q` is as `asked` says. */
export const isAs = (q: SavedQuery, asked: SavedQueryChange): boolean =>
  (asked.title === undefined || q.title === asked.title) &&
  (asked.area === undefined || q.area === asked.area) &&
  (asked.spec === undefined || isSameSpec(q.spec, asked.spec));

/** Changes that are remembered: each has a whole query. */
const MOST = 50;
/** States that came of a rename sent twice. */
const MOST_UNSURE = 100;

const stateOf = (uid: string, etag: string): string => `${uid}.${etag}`;

/**
 * The changes that one person sends. An answer that is lost leaves it open whether it was done, so what was sent from a state is
 * remembered: one that is refused is done if all of it is there already, and goes on from there if that is what was sent before.
 * Of many the oldest is forgotten: then one is refused that could have gone on.
 */
export class Changes {
  /** From which state, and how the query is if that was done, as far as it is known. */
  #sent: { readonly of: string; readonly made: SavedQueryChange }[] = [];
  /** States that one's own change has made, though perhaps of somebody else's (`isSure`). */
  readonly #unsure = new Set<string>();

  /** How many are remembered. */
  get size(): number {
    return this.#sent.length;
  }

  /** Whether `q` is as one's own last change left it, and it is only unknown whether somebody else changed it before that. */
  isUnsure(q: SavedQuery): boolean {
    return this.#unsure.has(stateOf(q.uid, q.etag));
  }

  /**
   * Changes `uid` from the state `etag`. `was`: what is known of that state beside `asked`. `isSure`: it is one change of that
   * state; else somebody else may have changed what wasn't asked for.
   */
  async change(
    api: SavedQueriesApi,
    uid: string,
    etag: string,
    asked: SavedQueryChange,
    was: SavedQueryChange = {},
  ): Promise<{ readonly q: SavedQuery; readonly isSure: boolean }> {
    const key = stateOf(uid, etag);
    this.#sent = [...this.#sent, { of: key, made: { ...was, ...asked } }].slice(-MOST);
    try {
      const q = await api.update(uid, etag, asked);
      if (this.#unsure.has(key)) this.#doubt(q);
      return { q, isSure: true };
    } catch (e) {
      const there = currentOf(e);
      if (there === null) throw e;
      if (isAs(there, asked)) return { q: this.#doubt(there), isSure: false };
      // Only over what is known to be one's own.
      const isOwn = this.#sent.some(
        ({ of, made }) =>
          of === key && Object.keys(asked).every((k) => k in made) && isAs(there, made),
      );
      if (!isOwn) throw e;
      return { q: this.#doubt(await api.update(uid, there.etag, asked)), isSure: false };
    }
  }

  #doubt(q: SavedQuery): SavedQuery {
    this.#unsure.add(stateOf(q.uid, q.etag));
    for (const oldest of this.#unsure) {
      if (this.#unsure.size <= MOST_UNSURE) break;
      this.#unsure.delete(oldest);
    }
    return q;
  }
}
