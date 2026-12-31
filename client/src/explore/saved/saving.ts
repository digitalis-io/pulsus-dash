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

/** The changes that one page sends. */
export class Changes {
  /** Changes `uid` from the state `etag`. */
  async change(
    api: SavedQueriesApi,
    uid: string,
    etag: string,
    asked: SavedQueryChange,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- not yet
    _was: SavedQueryChange = {},
  ): Promise<SavedQuery> {
    return changeQuery(api, uid, etag, asked);
  }
}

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
    const now = currentOf(e);
    if (now !== null && isAs(now, asked)) return now;
    throw e;
  }
}
