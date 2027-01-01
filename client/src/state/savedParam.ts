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

/** The largest ETag of the server (int64). Above it `If-Match` is refused as malformed. */
const LAST_ETAG = '9223372036854775807';
const FORM = /^([a-z0-9-]{1,40})(?:\.([1-9]\d{0,18}))?$/;

/** Whether `a` came after `b`: the server only counts up. Digits without a leading zero: of the same length they compare as text. */
export const isLater = (a: string, b: string): boolean =>
  a.length === b.length ? a > b : a.length > b.length;

/** The first value; null: there is none, or it can't be read. */
export function readSaved(rest: readonly SearchParamPair[]): SavedParam | null {
  const [, uid, etag = null] = FORM.exec(rest.find(([k]) => k === SAVED_PARAM)?.[1] ?? '') ?? [];
  if (uid === undefined) return null;
  const known = etag !== null && !isLater(etag, LAST_ETAG);
  return { uid, etag: known ? etag : null };
}

/** As the address has it; empty: none. */
export const savedText = (saved: SavedParam | null): string =>
  saved === null ? '' : saved.etag === null ? saved.uid : `${saved.uid}.${saved.etag}`;

/** `rest` with `saved` in place of the one it had, sorted by key; null takes it out. */
export function withSaved(
  rest: readonly SearchParamPair[],
  saved: SavedParam | null,
): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => k !== SAVED_PARAM);
  if (saved !== null) out.push([SAVED_PARAM, savedText(saved)]);
  // Array.prototype.sort is stable; `<` compares UTF-16 code units, as `readContextSearch`.
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
