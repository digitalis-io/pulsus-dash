/**
 * Saving a new query (SRF-083): once, however often it is sent. An answer that is lost leaves it open whether it was done, so what
 * is there is looked at before it is sent again, and stays if somebody else has changed it.
 */
import { isUidTaken, type SavedQueriesApi, type SavedQuery } from '../../api/savedQueries';
import { isApiError } from '../../api/types';
import { Changes, isAs, type Asked } from './saving';
import { newUid } from './uid';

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
      return (await new Changes().change(api, this.#uid, there.etag, asked)).q;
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
