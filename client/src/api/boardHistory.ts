/**
 * The history of boards (SRF-023; `docs/server/boards-api.md`): versions with what each changed, and the moves and
 * deletions between them. The pages of a board's history load the client's half (`Api.boardHistory`).
 */
import type { components } from './gen/schema';
import { isApiError, type SaveResult } from './types';

type S = components['schemas'];

/** One fact about what changed. */
export type BoardChange = Readonly<S['BoardChange']>;
export type BoardChanges = Readonly<S['BoardChanges']>;
/** Without `source` it is one that the reader sees only because it was live when the board came to Shared. */
export type BoardVersionInfo = Readonly<S['BoardVersionInfo']>;
/** `version` is the board's at that moment: it happened after that one and before the next. */
export type BoardHistoryEvent = Readonly<S['BoardHistoryEvent']>;
export type BoardVersionList = Readonly<S['BoardVersionList']>;
/** What a restore would change. `private`: it needs `showPrivate`, whatever the version itself says. */
export type BoardRestorePreview = Readonly<S['BoardRestorePreview']>;
/** An alert rule that would lose its panel, or differ from it. */
export type RestoredRule = Readonly<S['RestoredRule']>;
export type BoardRestore = Readonly<S['BoardRestore']>;
/** A row of the deleted boards: `uid` is the one it has now, `folder` where it would come back to. */
export type DeletedBoard = Readonly<S['DeletedBoard']>;
export type DeletedBoardList = Readonly<S['DeletedBoardList']>;
export type BoardReturn = Readonly<S['BoardReturn']>;
export type BoardReturned = Readonly<S['BoardReturned']>;

/** No answer came, or none that says anything: what was asked for may be done. Every other error is a refusal. */
export const isUnanswered = (e: unknown): boolean =>
  isApiError(e, 'network') || isApiError(e, 'unknown') || isApiError(e, 'badResponse');

/** Errors: `notFound` for a board that isn't there or that the reader may not see, `unavailable`, `network`. */
export interface BoardHistoryApi {
  /** At most 50 versions older than `before`, or the newest, newest first. */
  list(uid: string, before?: number, signal?: AbortSignal): Promise<BoardVersionList>;
  /** Writes nothing. `conflict` with the hint `version_unreadable` when it or the live board can't be read. */
  previewRestore(uid: string, version: number, signal?: AbortSignal): Promise<BoardRestorePreview>;
  /**
   * Saves the board as it was in `version`. `etag`: of the board last read. Errors: `BoardConflictError` when somebody saved
   * since, `conflict` with a hint (`private`, `version_unreadable`), `invalid`, `notFound`.
   */
  restore(uid: string, version: number, etag: string, how: BoardRestore): Promise<SaveResult>;
  /** The boards that the reader may bring back, the last deleted first, 50 at a time. `q`: a part of the title, '' for all. */
  deleted(q: string, cursor?: string, signal?: AbortSignal): Promise<DeletedBoardList>;
  /** Errors: `invalid` with `/folder`, `notFound`, `conflict` with the hint `not_deleted` or `private`. */
  bringBack(uid: string, how: BoardReturn): Promise<BoardReturned>;
}
