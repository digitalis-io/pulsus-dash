/**
 * Saved queries (SRF-083; `docs/server/saved-queries.md`): what the PromQL or the LogQL page shows, under a name. The two pages load
 * the client's half when it is first needed (`Api.savedQueries`).
 */
import type { components } from './gen/schema';
import { ApiError, isApiError } from './types';

type S = components['schemas'];

export type SavedQuery = Readonly<S['SavedQuery']>;
export type SavedQuerySpec = Readonly<S['SavedQuerySpec']>;
export type SavedQueryLang = S['SavedQueryLang'];
/** Personal or Shared. */
export type SavedQueryArea = S['SavedQueryArea'];
export type SavedQuerySummary = Readonly<S['SavedQuerySummary']>;
/** `private` false: nobody signs in yet, and everybody sees what is in Personal. */
export type SavedQueryList = Readonly<S['SavedQueryList']>;
/** With its uid: a create that is sent again can't make a second one. */
export type SavedQueryNew = Readonly<S['SavedQueryCreate']> & { readonly uid: string };
export type SavedQueryChange = Readonly<S['SavedQueryUpdate']>;

/** Errors: `invalid` with `fields`, `conflict` (`SavedQueryStaleError`, `isUidTaken`), `forbidden`, `notFound`, `network`. */
export interface SavedQueriesApi {
  /** Those in Shared and one's own, the last changed first. */
  list(lang: SavedQueryLang, signal?: AbortSignal): Promise<SavedQueryList>;
  get(uid: string, signal?: AbortSignal): Promise<SavedQuery>;
  create(q: SavedQueryNew): Promise<SavedQuery>;
  /** `SavedQueryStaleError` when `etag` isn't its state any more. */
  update(uid: string, etag: string, change: SavedQueryChange): Promise<SavedQuery>;
  /** For good; as `update`. */
  remove(uid: string, etag: string): Promise<void>;
}

/** Somebody changed the query since it was read; `current` is how it is now. Nothing was written. */
export class SavedQueryStaleError extends ApiError {
  readonly current: SavedQuery;

  constructor(current: SavedQuery) {
    super('conflict', 'the saved query was changed since it was read');
    this.name = 'SavedQueryStaleError';
    this.current = current;
  }
}

/** A create whose uid is in use: with a uid of one's own, by the create before whose answer was lost. */
export const isUidTaken = (e: unknown): boolean =>
  isApiError(e, 'conflict') && e.detail.hint?.['reason'] === 'uid_taken';
