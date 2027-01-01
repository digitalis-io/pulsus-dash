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

/**
 * The changes that one page sends. An answer that is lost leaves it open whether it was done, so what was sent from a state is
 * remembered: one that is refused is done if all of it is there already, and goes on from there if that is what was sent before.
 */
export class Changes {
  /** By uid and state: how the query is if that was done, as far as it is known. */
  readonly #sent = new Map<string, SavedQueryChange[]>();

  /** What was sent that is remembered. */
  get size(): number {
    return [...this.#sent.values()].reduce((n, x) => n + x.length, 0);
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
    const key = `${uid}.${etag}`;
    const sent = this.#sent.get(key) ?? [];
    this.#sent.set(key, sent);
    sent.push({ ...was, ...asked });
    try {
      return { q: await api.update(uid, etag, asked), isSure: true };
    } catch (e) {
      const there = currentOf(e);
      if (there === null) throw e;
      if (isAs(there, asked)) return { q: there, isSure: false };
      // Only over what is known to be one's own.
      const isOwn = sent.some((s) => Object.keys(asked).every((k) => k in s) && isAs(there, s));
      if (!isOwn) throw e;
      return { q: await api.update(uid, there.etag, asked), isSure: false };
    }
  }
}
