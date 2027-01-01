/** The routes of saved queries for `HttpApi`, loaded when a query page first needs them. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import type {
  SavedQueriesApi,
  SavedQuery,
  SavedQueryChange,
  SavedQueryLang,
  SavedQueryList,
  SavedQueryNew,
} from '../savedQueries';
import { ApiError } from '../types';
import { call, sig } from './contacts';

const ALL = '/api/dash/v1/saved-queries';
const ONE = `${ALL}/{uid}` as const;
const at = (uid: string, etag: string) => ({
  params: { path: { uid }, header: { 'If-Match': `"${etag}"` } },
});
/** Refused, with how it is now (`currentOf`). */
const stale = (current: SavedQuery): ApiError =>
  Object.assign(new ApiError('conflict', 'the saved query was changed since it was read'), {
    current,
  });

export class HttpSavedQueries implements SavedQueriesApi {
  constructor(private readonly client: Client<paths>) {}

  list(lang: SavedQueryLang, signal?: AbortSignal): Promise<SavedQueryList> {
    return call(() => this.client.GET(ALL, { params: { query: { lang } }, ...sig(signal) }));
  }

  get(uid: string, signal?: AbortSignal): Promise<SavedQuery> {
    return call(() => this.client.GET(ONE, { params: { path: { uid } }, ...sig(signal) }));
  }

  create(q: SavedQueryNew): Promise<SavedQuery> {
    return call(() => this.client.POST(ALL, { body: q }));
  }

  async update(uid: string, etag: string, change: SavedQueryChange): Promise<SavedQuery> {
    const init = { ...at(uid, etag), body: change };
    return (await call(() => this.client.PATCH(ONE, init), stale)).saved_query;
  }

  async remove(uid: string, etag: string): Promise<void> {
    await call(() => this.client.DELETE(ONE, at(uid, etag)), stale);
  }
}
