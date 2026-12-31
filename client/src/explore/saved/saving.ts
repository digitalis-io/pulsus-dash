/**
 * How a saved query is written (SRF-083): once, however often it is sent, and never over what somebody else has made of it in the
 * meantime. An answer that is lost leaves it open whether it was done, so what is there is looked at before anything is sent again.
 */
import {
  isUidTaken,
  SavedQueryStaleError,
  type SavedQueriesApi,
  type SavedQuery,
  type SavedQueryArea,
  type SavedQueryChange,
  type SavedQuerySpec,
} from '../../api/savedQueries';
import { isApiError } from '../../api/types';
import { isSameSpec } from './spec';
import { newUid } from './uid';

/** All that is asked for. */
export interface Asked {
  readonly title: string;
  readonly area: SavedQueryArea;
  readonly spec: SavedQuerySpec;
}

/** Whether `q` is as `asked` says. */
const isAs = (q: SavedQuery, asked: SavedQueryChange): boolean =>
  (asked.title === undefined || q.title === asked.title) &&
  (asked.area === undefined || q.area === asked.area) &&
  (asked.spec === undefined || isSameSpec(q.spec, asked.spec));

/** Changes `uid` from the state `etag`. One that is refused though it says all of it already was sent before: it is done. */
export async function changeQuery(
  api: SavedQueriesApi,
  uid: string,
  etag: string,
  asked: SavedQueryChange,
): Promise<SavedQuery> {
  try {
    return await api.update(uid, etag, asked);
  } catch (e) {
    if (e instanceof SavedQueryStaleError && isAs(e.current, asked)) return e.current;
    throw e;
  }
}

/** One new query, from the opening of the dialog until it is saved. */
export class NewQuery {
  #uid = newUid();
  /** What was sent under this uid. */
  #sent: Asked[] = [];

  async save(api: SavedQueriesApi, asked: Asked): Promise<SavedQuery> {
    this.#sent.push(asked);
    try {
      return await api.create({ uid: this.#uid, ...asked });
    } catch (e) {
      if (!isUidTaken(e)) throw e;
    }
    // An earlier one got there, and its answer was lost.
    const there = await this.#there(api);
    if (there !== null && isAs(there, asked)) return there;
    if (there !== null && this.#sent.some((s) => isAs(there, s)))
      return changeQuery(api, this.#uid, there.etag, asked);
    // Somebody has changed it since, or taken it: that stays, and this becomes another one.
    this.#uid = newUid();
    this.#sent = [asked];
    return api.create({ uid: this.#uid, ...asked });
  }

  async #there(api: SavedQueriesApi): Promise<SavedQuery | null> {
    try {
      return await api.get(this.#uid);
    } catch (e) {
      if (isApiError(e, 'notFound')) return null;
      throw e;
    }
  }
}
