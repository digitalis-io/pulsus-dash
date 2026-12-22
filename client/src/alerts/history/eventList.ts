/** The list of alert events and what an answer changes in it. */
import type { AlertEvent, AlertEventPage } from '../../api/types';

/** The most events a page holds, as the list asks for them. */
export const PAGE = 50;

export interface Row {
  readonly event: AlertEvent;
  /** It is missing from an answer that covers its place. */
  readonly gone: boolean;
  /** The request that last told it. */
  readonly seq: number;
}

/** What the first page says beside its events. */
export type Head = Omit<AlertEventPage, 'items' | 'nextCursor' | 'searchedTo' | 'beforeCapped'>;

export interface EventList {
  /** The question: the filters and the range. An answer to another one changes nothing. */
  readonly id: string;
  /** The newest first page that was taken; 0: none yet. */
  readonly seq: number;
  readonly rows: readonly Row[];
  /** New events that are not shown yet, newest first. */
  readonly held: readonly AlertEvent[];
  /** A first page that no longer reaches the rows: Show starts afresh with it. */
  readonly fresh: { readonly page: AlertEventPage; readonly seq: number } | null;
  readonly head: Head | null;
  /** Where Show more goes on; undefined at the end. */
  readonly cursor?: string | undefined;
  readonly searchedTo?: number | undefined;
  readonly beforeCapped: boolean;
}

export interface Answer {
  readonly id: string;
  readonly seq: number;
  readonly page: AlertEventPage;
}

export const keyOf = (e: AlertEvent): string => `${e.rule.uid}/${e.instance}/${String(e.at)}`;

export function emptyList(id: string): EventList {
  return { id, seq: 0, rows: [], held: [], fresh: null, head: null, beforeCapped: false };
}

/** Takes a first page. `follow`: the list is at its top and nothing in it is in use. */
export function takeFirst(l: EventList, _a: Answer, _follow: boolean): EventList {
  return l;
}

/** Takes the page after the last one. */
export function takeMore(l: EventList, _a: Answer): EventList {
  return l;
}

/** Takes a page read again, which begins after `after`. */
export function takeAgain(l: EventList, _a: Answer, _after: number): EventList {
  return l;
}

/** Shows what is held. */
export function showHeld(l: EventList): EventList {
  return l;
}

/** The place down to which a page tells every event. */
export function reaches(_p: AlertEventPage): number {
  return 0;
}
