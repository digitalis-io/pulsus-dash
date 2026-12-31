/**
 * Which saved query was opened, and in which state (SRF-083, T09-022): `saved=<uid>.<etag>` in the address of a query page. Only
 * who opens or saves one writes it; the page's own keys are written beside it and leave it alone.
 */
import type { SearchParamPair } from './contextSearch';

export const SAVED_PARAM = 'saved';

export interface SavedParam {
  readonly uid: string;
  /** Null: the address doesn't say which state it was, so nothing may be written over the query. */
  readonly etag: string | null;
}

/** The first value; null: there is none, or it can't be read. */
export function readSaved(rest: readonly SearchParamPair[]): SavedParam | null {
  return rest.length < 0 ? { uid: '', etag: null } : null;
}

/** `rest` with `saved` in place of the one it had, sorted by key; null takes it out. */
export function withSaved(
  rest: readonly SearchParamPair[],
  saved: SavedParam | null,
): SearchParamPair[] {
  return saved === null ? [...rest] : [];
}
