/**
 * Saved queries (SRF-083; `docs/server/saved-queries.md`): what the PromQL, the LogQL or the TraceQL page shows, under a name. The pages load
 * the client's half when it is first needed (`Api.savedQueries`).
 */
import type { components } from './gen/schema';
import { isApiError } from './types';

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

/** Errors: `invalid` with `fields`, `conflict` (`currentOf`, `isUidTaken`), `forbidden`, `notFound`, `network`. */
export interface SavedQueriesApi {
  /** Those in Shared and one's own, the last changed first. */
  list(lang: SavedQueryLang, signal?: AbortSignal): Promise<SavedQueryList>;
  get(uid: string, signal?: AbortSignal): Promise<SavedQuery>;
  create(q: SavedQueryNew): Promise<SavedQuery>;
  /** A `conflict` with `currentOf` when `etag` isn't its state any more. */
  update(uid: string, etag: string, change: SavedQueryChange): Promise<SavedQuery>;
  /** For good; as `update`. */
  remove(uid: string, etag: string): Promise<void>;
}

/** How the query is now, when `e` says that somebody changed it since it was read; else null. Nothing was written. */
export function currentOf(e: unknown): SavedQuery | null {
  return isApiError(e, 'conflict') && 'current' in e ? (e.current as SavedQuery) : null;
}

/** A create whose uid is in use: with a uid of one's own, by the create before whose answer was lost. */
export const isUidTaken = (e: unknown): boolean =>
  isApiError(e, 'conflict') && e.detail.hint?.['reason'] === 'uid_taken';
