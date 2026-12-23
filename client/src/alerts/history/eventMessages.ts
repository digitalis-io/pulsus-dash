/**
 * The messages about one alert, as its page holds them (#792 §4.2): the newest page, read again and again,
 * and the older ones that were asked for. A message never goes once it is known, but what became of it can
 * change while it is being sent. Pure: `useEvent` reads.
 */
import type { AlertEventMessages } from '../../api/types';

export type Message = AlertEventMessages['items'][number];

/** The newest page, which is polled, and what Show older adds. */
export const NEWEST = 20;
export const OLDER = 50;
/** Below the newest page only messages still being sent are read again, by at most so many large pages. */
export const AGAIN = 200;
export const AGAIN_PAGES = 5;

export interface Messages {
  /** Newest first, without a hole down to `cursor`. */
  readonly items: readonly Message[];
  /** Where Show older goes on; undefined at the first message. */
  readonly cursor?: string;
  readonly toldBefore?: AlertEventMessages['toldBefore'];
  /** When the newest page was read. */
  readonly at: number;
  /** When those still being sent below it were. */
  readonly again: number;
  /** Those that were being sent and lay further down than that went. */
  readonly unread: readonly string[];
  /** Refresh was pressed: the next answer starts the list afresh. */
  readonly over?: true;
}

export const idOf = (m: Message): string => `${m.job} ${String(m.startsAt)}`;

export const isSending = (m: Message): boolean => m.outcome === 'retrying';

/** Takes the newest page. When it no longer reaches what was known, the list starts afresh with it. */
export function takeNewest(l: Messages | null, page: AlertEventMessages, at: number): Messages {
  const { items, nextCursor: cursor, toldBefore } = page;
  const told = { at, ...(toldBefore === undefined ? {} : { toldBefore }) };
  const known = new Set(l?.items.map(idOf));
  if (l === null || cursor === undefined || !items.some((m) => known.has(idOf(m)))) {
    return { ...told, items, again: at, unread: [], ...(cursor === undefined ? {} : { cursor }) };
  }
  const fresh = new Set(items.map(idOf));
  return {
    ...told,
    items: [...items, ...l.items.filter((m) => !fresh.has(idOf(m)))],
    again: l.again,
    unread: l.unread,
    ...(l.cursor === undefined ? {} : { cursor: l.cursor }),
  };
}

/** Takes the page after `cursor`; nothing when the list goes on from somewhere else by now. */
export function takeOlder(l: Messages, cursor: string, page: AlertEventMessages): Messages {
  if (l.cursor !== cursor) return l;
  const known = new Set(l.items.map(idOf));
  return {
    at: l.at,
    ...(l.over === undefined ? {} : { over: l.over }),
    again: l.again,
    unread: l.unread,
    ...(l.toldBefore === undefined ? {} : { toldBefore: l.toldBefore }),
    items: [...l.items, ...page.items.filter((m) => !known.has(idOf(m)))],
    ...(page.nextCursor === undefined ? {} : { cursor: page.nextCursor }),
  };
}

/**
 * Tells the known messages anew from the pages read again, one after the other from the newest page on;
 * `left` were being sent and are not in them. A message is listed by when it was queued but recorded
 * only when its body is made, so the pages can hold one that is new between those known: it takes its place.
 */
export function takeAgain(
  l: Messages,
  read: readonly Message[],
  left: readonly string[],
  again: number,
): Messages {
  const now = new Map(read.map((m) => [idOf(m), m]));
  const known = new Set(l.items.map(idOf));
  /** The new ones by the known message that they stand above. */
  const above = new Map<string, Message[]>();
  let late: Message[] = [];
  for (const m of read) {
    if (known.has(idOf(m))) {
      above.set(idOf(m), late);
      late = [];
    } else late.push(m);
  }
  const items = l.items.flatMap((m) => [...(above.get(idOf(m)) ?? []), now.get(idOf(m)) ?? m]);
  // Below the last one known they belong to the list only when it has no more to show.
  return { ...l, items: l.cursor === undefined ? [...items, ...late] : items, unread: left, again };
}
