/** The board tree's strings (#877): `t` over `i18n/messages.boardTree.ts`, and its counts. */
import { isApiError } from '../../api/types';
import { boardTreeMessages, type BoardTreeMessageId } from '../../i18n/messages.boardTree';
import { fill } from '../../i18n/start';

export function tt(
  id: BoardTreeMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  return fill(boardTreeMessages[id], values);
}

/** "12 boards and 2 folders"; '' for none. */
export function countText(boards: number, folders: number): string {
  const one = (n: number, kind: 'board' | 'folder'): string =>
    n === 0 ? '' : n === 1 ? tt(`${kind}.one`) : tt(`${kind}.many`, { n });
  const [a, b] = [one(boards, 'board'), one(folders, 'folder')];
  return a !== '' && b !== '' ? tt('both', { a, b }) : a + b;
}

/**
 * A refused change in words; `at` is the pointer of the refused field ('' for none). `dropped`: there is no
 * dialog around the words, so they name the folder.
 */
export function refusal(
  e: unknown,
  to = '',
  dropped = false,
): { readonly at: string; readonly text: string } {
  if (isApiError(e, 'notFound')) return { at: '', text: tt('gone') };
  const f = isApiError(e, 'invalid') ? e.fields[0] : undefined;
  if (f === undefined || !Object.hasOwn(boardTreeMessages, f.messageKey))
    return { at: '', text: tt('failed') };
  if (dropped && f.messageKey === 'folders.title.taken')
    return { at: f.pointer, text: tt('folders.title.takenIn', { to }) };
  const title = isApiError(e) ? e.detail.hint?.['title'] : undefined;
  return {
    at: f.pointer,
    text: tt(f.messageKey as BoardTreeMessageId, {
      to,
      title: typeof title === 'string' ? title : '',
    }),
  };
}

/** Refused because the folder it was to go into is gone. */
export const isGone = (e: unknown): boolean =>
  isApiError(e, 'invalid') &&
  e.fields.some((f) => /\.(folder|parent)\.unknown$/.test(f.messageKey));
