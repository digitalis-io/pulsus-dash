/** The strings of a board's history: `t` over `i18n/messages.boardHistory.ts`, and lists in words. */
import { boardHistoryMessages } from '../../../i18n/messages.boardHistory';
import { fill } from '../../../i18n/start';

export type HistoryTextId = keyof typeof boardHistoryMessages;

export const tbh = (
  id: HistoryTextId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(boardHistoryMessages[id], values);

/** The string for a name that the server gave, or null for one that this page doesn't know. */
export const known = (prefix: 'kind' | 'part', name: string): string | null => {
  const id = `${prefix}.${name}`;
  return Object.hasOwn(boardHistoryMessages, id) ? tbh(id as HistoryTextId) : null;
};

/** "a", "a and b", "a, b and c". */
export function listed(all: readonly string[]): string {
  const last = all.at(-1) ?? '';
  return all.length < 2 ? last : `${all.slice(0, -1).join(', ')} and ${last}`;
}
