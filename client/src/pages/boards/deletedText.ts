/** The strings of the deleted boards, and what a refusal to bring one back means. */
import { isUnanswered, type DeletedBoard } from '../../api/boardHistory';
import { isApiError } from '../../api/types';
import { deletedBoardsMessages } from '../../i18n/messages.deletedBoards';
import { fill } from '../../i18n/start';
import { tt } from '../../shell/tree/text';

export const td = (
  id: keyof typeof deletedBoardsMessages,
  values?: Readonly<Record<string, string | number>>,
): string => fill(deletedBoardsMessages[id], values);

/** The titles on the way, the area first. */
export const wayOf = (
  { area }: Pick<DeletedBoard, 'area'>,
  titles: readonly string[],
): readonly string[] => [tt(area), ...titles];

export const placeOf = (row: DeletedBoard, titles: readonly string[] = row.place): string =>
  wayOf(row, titles).join(' / ');

const reasonOf = (e: unknown): unknown =>
  isApiError(e, 'conflict') ? e.detail.hint?.['reason'] : undefined;

/** Everyone would see what only one person saw: the server wants to hear that this is meant. */
export const isPrivateAsked = (e: unknown): boolean => reasonOf(e) === 'private';

/** Nothing can bring it back: the list is old. */
export const isOver = (e: unknown): boolean =>
  isApiError(e, 'notFound') || reasonOf(e) === 'not_deleted';

/** The folder it was to go into is gone, or is in the other area by now. */
export const isFolderRefused = (e: unknown): boolean =>
  isApiError(e, 'invalid') && e.fields.length > 0;

export function whyNot(e: unknown, title: string): string {
  if (isApiError(e, 'notFound')) return td('gone', { title });
  if (reasonOf(e) === 'not_deleted') return td('not.deleted', { title });
  if (isApiError(e, 'forbidden')) return td('forbidden', { title });
  if (isApiError(e, 'invalid')) return td('refused', { title });
  return td(isUnanswered(e) ? 'unsure' : 'not.back', { title });
}
