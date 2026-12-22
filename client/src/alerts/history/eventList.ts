/**
 * The list of alert events and what an answer changes in it (#792 §4.1): a known event is told anew
 * where it is; a new one is shown, or held while the list is in use; one that is missing is muted
 * only when the answer covers its place, so an event that new ones pushed off the first page stays as
 * it is. Pure: `useEventList` reads, this decides.
 */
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

/** An event's place: its start, those whose start isn't known last. */
export const place = (e: AlertEvent): number => (e.startsBefore ? -1 : e.start);

/**
 * The place down to which a page tells every event: those above it, and at it only without a cursor.
 * An event that isn't in the answer although its place lies above has gone.
 */
export function reaches(p: AlertEventPage): number {
  if (p.nextCursor === undefined) return -Infinity;
  const last = p.items.at(-1);
  return p.searchedTo ?? (last === undefined ? Infinity : place(last));
}

/** The rows with `events` put in where they belong. */
function insert(rows: readonly Row[], events: readonly AlertEvent[], seq: number): Row[] {
  const out = [...rows];
  for (const event of events) {
    const at = out.findIndex((r) => place(r.event) < place(event));
    out.splice(at < 0 ? out.length : at, 0, { event, gone: false, seq });
  }
  return out;
}

/** What `page` says of the rows whose place is below `after`, and the events that are new. */
function told(
  l: EventList,
  { page, seq }: Answer,
  after: number,
): { readonly rows: Row[]; readonly held: AlertEvent[] } {
  const items = new Map(page.items.map((e) => [keyOf(e), e]));
  const to = reaches(page);
  const covered = (e: AlertEvent): boolean => place(e) < after && place(e) > to;
  const rows = l.rows.map((r) => {
    if (r.seq > seq) return r;
    const event = items.get(keyOf(r.event));
    if (event !== undefined) return { event, gone: false, seq };
    return covered(r.event) ? { ...r, gone: true, seq } : r;
  });
  const shown = new Set(rows.map((r) => keyOf(r.event)));
  const held = new Map(
    l.held.filter((e) => items.has(keyOf(e)) || !covered(e)).map((e) => [keyOf(e), e]),
  );
  for (const [k, e] of items) if (!shown.has(k)) held.set(k, e);
  return { rows, held: [...held.values()].sort((a, b) => place(b) - place(a)) };
}

/** A list that begins with `page` alone. */
function begin(id: string, page: AlertEventPage, seq: number): EventList {
  return {
    ...emptyList(id),
    seq,
    head: page,
    rows: page.items.map((event) => ({ event, gone: false, seq })),
    ...tail(page),
  };
}

const tail = (p: AlertEventPage) => ({
  cursor: p.nextCursor,
  searchedTo: p.searchedTo,
  beforeCapped: p.beforeCapped === true,
});

/** Takes a first page. `follow`: the list is at its top and nothing in it is in use. */
export function takeFirst(l: EventList, a: Answer, follow: boolean): EventList {
  if (a.id !== l.id || a.seq <= l.seq) return l;
  const { page, seq } = a;
  // Nothing is shown and nothing was found further down: the answer is the list.
  if (l.seq === 0) return begin(l.id, page, seq);
  // The same for a list that was empty to its end, when more came than the page holds.
  const whole = l.rows.length === 0 && l.cursor === undefined && page.nextCursor !== undefined;
  if (whole) return begin(l.id, page, seq);
  const { rows, held } = told(l, a, Infinity);
  const next = { ...l, seq, head: page, rows, held, fresh: null };
  const top = rows[0];
  if (page.items.length > 0 && page.nextCursor !== undefined && top !== undefined) {
    const known = page.items.some((e) => rows.some((r) => keyOf(r.event) === keyOf(e)));
    // More new events than a page holds: between them and the rows some are not known.
    if (!known && reaches(page) >= place(top.event)) {
      return { ...next, held: [], fresh: { page, seq } };
    }
  }
  return follow ? showHeld(next) : next;
}

/** Takes the page after the last one. */
export function takeMore(l: EventList, a: Answer, _from: string): EventList {
  if (a.id !== l.id) return l;
  const known = new Map(a.page.items.map((e) => [keyOf(e), e]));
  const rows = l.rows.map((r) => {
    const event = known.get(keyOf(r.event));
    known.delete(keyOf(r.event));
    return event === undefined || r.seq > a.seq ? r : { event, gone: false, seq: a.seq };
  });
  return {
    ...l,
    rows: insert(rows, [...known.values()], a.seq),
    held: l.held.filter((e) => !a.page.items.some((x) => keyOf(x) === keyOf(e))),
    ...tail(a.page),
  };
}

/** Takes a page read again, which begins below the place `after`. */
export function takeAgain(l: EventList, a: Answer, after: number): EventList {
  return a.id === l.id ? { ...l, ...told(l, a, after) } : l;
}

/** Shows what is held. */
export function showHeld(l: EventList): EventList {
  if (l.fresh !== null) return begin(l.id, l.fresh.page, l.fresh.seq);
  if (l.held.length === 0) return l;
  return { ...l, rows: insert(l.rows, l.held, l.seq), held: [] };
}
