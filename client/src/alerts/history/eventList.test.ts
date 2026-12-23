/** What an answer changes in the list of alert events (#792 §4.1). */
import { describe, expect, it } from 'vitest';
import { alertEvent } from '../../api/stub/events';
import type { AlertEvent, AlertEventPage } from '../../api/types';
import {
  emptyList,
  keyOf,
  showHeld,
  takeAgain,
  takeFirst as take,
  takeMore,
  type Answer,
  type EventList,
} from './eventList';

/** `take` of a page asked for at minute `sent`; before every event unless a test says when. */
const takeFirst = (l: EventList, a: Answer, follow: boolean, sent = 0): EventList =>
  take(l, { ...a, sent: sent * 60_000 }, follow);

/** The event that began at minute `n`. */
const ev = (n: number, over: Partial<AlertEvent> = {}): AlertEvent =>
  alertEvent(n * 60_000, { instance: String(n).padStart(32, '0'), ...over });
const page = (
  events: readonly AlertEvent[],
  over: Partial<AlertEventPage> = {},
): AlertEventPage => ({
  items: [...events],
  firingNow: 0,
  gaps: [],
  etag: null,
  ...over,
});
const down = (from: number, to: number): AlertEvent[] =>
  Array.from({ length: from - to + 1 }, (_, i) => ev(from - i));
const first = (events: readonly AlertEvent[], over?: Partial<AlertEventPage>): EventList =>
  takeFirst(emptyList('q'), { id: 'q', seq: 1, page: page(events, over) }, true);
const minutes = (l: EventList): number[] => l.rows.map((r) => r.event.start / 60_000);
const gone = (l: EventList): number[] =>
  l.rows.filter((r) => r.gone).map((r) => r.event.start / 60_000);
const held = (l: EventList): number[] => l.held.map((e) => e.start / 60_000);

describe('the first page', () => {
  it('fills an empty list, with what it says and where to go on', () => {
    const l = first(down(9, 7), { firingNow: 3, nextCursor: 'c', searchedTo: 5 });
    expect(minutes(l)).toEqual([9, 8, 7]);
    expect(l.head?.firingNow).toBe(3);
    expect([l.cursor, l.searchedTo, l.seq]).toEqual(['c', 5, 1]);
  });

  it('drops an answer to another question, and one older than the one shown', () => {
    const l = first(down(9, 7));
    expect(minutes(l)).toEqual([9, 8, 7]);
    expect(takeFirst(l, { id: 'other', seq: 9, page: page([ev(20)]) }, true)).toBe(l);
    const newer = takeFirst(l, { id: 'q', seq: 5, page: page([ev(10), ...down(9, 7)]) }, true);
    expect(minutes(newer)).toEqual([10, 9, 8, 7]);
    expect(takeFirst(newer, { id: 'q', seq: 4, page: page(down(9, 7)) }, true)).toBe(newer);
  });

  it('updates a known event in its place', () => {
    const l = first(down(9, 7));
    const over = ev(8, { end: 9 * 60_000, endedBy: 'resolved' });
    const next = takeFirst(l, { id: 'q', seq: 2, page: page([ev(9), over, ev(7)]) }, false);
    expect(minutes(next)).toEqual([9, 8, 7]);
    expect(next.rows[1]?.event.endedBy).toBe('resolved');
  });

  it('puts new events in at the top, or holds them until Show', () => {
    const l = first(down(9, 7));
    const a = { id: 'q', seq: 2, page: page(down(11, 7)) };
    expect(minutes(takeFirst(l, a, true))).toEqual([11, 10, 9, 8, 7]);
    const kept = takeFirst(l, a, false);
    expect([minutes(kept), held(kept)]).toEqual([
      [9, 8, 7],
      [11, 10],
    ]);
    // Still held, and once each, at the next answer; the newest telling counts.
    const again = takeFirst(
      kept,
      { id: 'q', seq: 3, page: page([ev(12), ev(11, { silenced: true }), ...down(10, 7)]) },
      false,
    );
    expect(held(again)).toEqual([12, 11, 10]);
    expect(again.held[1]?.silenced).toBe(true);
    const shown = showHeld(again);
    expect([minutes(shown), held(shown)]).toEqual([[12, 11, 10, 9, 8, 7], []]);
    // Back at the top, the next answer shows them by itself.
    expect(minutes(takeFirst(again, { ...a, seq: 4 }, true))).toEqual([11, 10, 9, 8, 7]);
  });

  it('puts an event that comes to match later where it belongs', () => {
    const l = first([ev(9), ev(5)]);
    const next = takeFirst(l, { id: 'q', seq: 2, page: page([ev(9), ev(7), ev(5)]) }, true);
    expect(minutes(next)).toEqual([9, 7, 5]);
  });

  it('starts afresh on Show when 50 new events no longer reach the list', () => {
    const l = first(down(20, 10));
    const many = page(down(90, 41), { nextCursor: 'far', firingNow: 50 });
    const next = takeFirst(l, { id: 'q', seq: 2, page: many }, true);
    expect(minutes(next)).toEqual(minutes(l));
    expect(next.fresh?.page.items).toHaveLength(50);
    expect(next.head?.firingNow).toBe(50);
    const shown = showHeld(next);
    expect([minutes(shown)[0], shown.rows.length, shown.cursor, shown.fresh]).toEqual([
      90,
      50,
      'far',
      null,
    ]);
  });
});

it('a list that was empty takes a full page with its cursor', () => {
  const none = first([]);
  const next = takeFirst(
    none,
    { id: 'q', seq: 2, page: page(down(60, 11), { nextCursor: 'c' }) },
    false,
  );
  expect([next.rows.length, next.cursor, next.held.length]).toEqual([50, 'c', 0]);
});

describe('an event missing from an answer (review 2 finding 2)', () => {
  const fifty = down(60, 11);
  const l = first(fifty, { nextCursor: 'c' });

  it('stays as it is when a new alert pushed it off the first page', () => {
    const next = takeFirst(
      l,
      { id: 'q', seq: 2, page: page(down(61, 12), { nextCursor: 'd' }) },
      true,
    );
    expect(minutes(next)).toEqual([...down(61, 11)].map((e) => e.start / 60_000));
    expect(gone(next)).toEqual([]);
    // Show more still goes on from the last row.
    expect(next.cursor).toBe('c');
  });

  it('is muted when its place lies above the last item, and back when it is told again', () => {
    const without = fifty.filter((e) => e.start !== 30 * 60_000);
    const next = takeFirst(
      l,
      { id: 'q', seq: 2, page: page([...without, ev(10)], { nextCursor: 'd' }) },
      true,
    );
    expect(gone(next)).toEqual([30]);
    expect(minutes(next)).toContain(30);
    const back = takeFirst(next, { id: 'q', seq: 3, page: page(fifty, { nextCursor: 'c' }) }, true);
    expect(gone(back)).toEqual([]);
  });

  it('is muted above searchedTo only, and everywhere without a cursor', () => {
    const some = first([ev(40), ev(20)], { nextCursor: 'c', searchedTo: 15 * 60_000 });
    const answer = page([], { nextCursor: 'd', searchedTo: 25 * 60_000 });
    expect(gone(takeFirst(some, { id: 'q', seq: 2, page: answer }, true))).toEqual([40]);
    expect(gone(takeFirst(some, { id: 'q', seq: 2, page: page([]) }, true))).toEqual([40, 20]);
  });

  it('keeps matches of later pages through an empty first page', () => {
    const none = first([], { nextCursor: 'c', searchedTo: 50 * 60_000 });
    const found = takeMore(
      none,
      {
        id: 'q',
        seq: 2,
        page: page([ev(30)], { nextCursor: 'e', searchedTo: 10 * 60_000 }),
      },
      'c',
    );
    expect([minutes(found), found.cursor, found.searchedTo]).toEqual([[30], 'e', 10 * 60_000]);
    const polled = takeFirst(
      found,
      { id: 'q', seq: 3, page: page([], { nextCursor: 'f', searchedTo: 51 * 60_000 }) },
      true,
    );
    expect([minutes(polled), gone(polled), polled.cursor]).toEqual([[30], [], 'e']);
  });

  it('is not muted for an equal start at the edge', () => {
    const twin = ev(11, { instance: 'f'.repeat(32) });
    const both = first([...down(60, 12), ev(11), twin], { nextCursor: 'c' });
    const next = takeFirst(
      both,
      { id: 'q', seq: 2, page: page([...down(60, 12), ev(11)], { nextCursor: 'd' }) },
      true,
    );
    expect(gone(next)).toEqual([]);
  });
});

describe('later pages', () => {
  it('go below, without an event twice', () => {
    const l = first(down(9, 7), { nextCursor: 'c' });
    const more = takeMore(
      l,
      {
        id: 'q',
        seq: 2,
        page: page([ev(7), ev(6), ev(5)], { beforeCapped: true }),
      },
      'c',
    );
    expect(minutes(more)).toEqual([9, 8, 7, 6, 5]);
    expect([more.cursor, more.beforeCapped]).toEqual([undefined, true]);
    expect(takeMore(l, { id: 'other', seq: 2, page: page([ev(1)]) }, 'c')).toBe(l);
    // Nor a page that goes on from somewhere else: what lies between would be missing.
    expect(takeMore(l, { id: 'q', seq: 2, page: page([ev(1)]) }, 'elsewhere')).toBe(l);
  });

  it('read again tell their own stretch, and never undo newer news', () => {
    const l = takeMore(
      first(down(9, 7), { nextCursor: 'c' }),
      {
        id: 'q',
        seq: 2,
        page: page(down(6, 3)),
      },
      'c',
    );
    const resolved = ev(9, { end: 10 * 60_000, endedBy: 'resolved' });
    const polled = takeFirst(
      l,
      { id: 'q', seq: 4, page: page([resolved, ev(8), ev(7)], { nextCursor: 'c' }) },
      true,
    );
    const again = takeAgain(
      polled,
      {
        id: 'q',
        seq: 3,
        page: page([ev(9), ev(6), ev(4, { end: 5 * 60_000, endedBy: 'paused' })], {
          nextCursor: 'x',
        }),
      },
      7 * 60_000,
    );
    expect(gone(again)).toEqual([5]);
    expect(again.rows.find((r) => r.event.start === 4 * 60_000)?.event.endedBy).toBe('paused');
    expect(again.rows[0]?.event.endedBy).toBe('resolved');
  });
});

describe('what was only never loaded is not news (code review r1 finding 1)', () => {
  const l = first(down(120, 71), { nextCursor: 'c' });

  it('an event below the last row is left to Show more', () => {
    // One of the 50 ended, and the 51st moved up.
    const next = takeFirst(
      l,
      { id: 'q', seq: 2, page: page([...down(120, 91), ...down(89, 70)], { nextCursor: 'd' }) },
      false,
    );
    expect([held(next), gone(next), next.rows.length]).toEqual([[], [90], 50]);
  });

  it('nor from the pages read again further down', () => {
    const next = takeAgain(l, { id: 'q', seq: 3, page: page(down(70, 1)) }, 71 * 60_000);
    expect([held(next), next.rows.length, next.cursor]).toEqual([[], 50, 'c']);
  });

  it('nor below what was searched', () => {
    const some = first([ev(100)], { nextCursor: 'c', searchedTo: 80 * 60_000 });
    const next = takeFirst(
      some,
      { id: 'q', seq: 2, page: page([ev(110), ev(100), ev(90), ev(75)], { nextCursor: 'd' }) },
      false,
    );
    expect(held(next)).toEqual([110, 90]);
  });
});

describe('no hole in the list (code review r1 finding 2)', () => {
  it('a storm after a search without a match starts afresh', () => {
    const none = first([], { nextCursor: 'c', searchedTo: 50 * 60_000 });
    const deep = takeMore(
      none,
      { id: 'q', seq: 2, page: page([], { nextCursor: 'deep', searchedTo: 10 * 60_000 }) },
      'c',
    );
    const storm = page(down(200, 151), { nextCursor: 'near' });
    const next = takeFirst(deep, { id: 'q', seq: 3, page: storm }, true);
    expect([next.rows.length, next.cursor]).toEqual([50, 'near']);
    // The search that was going on belongs to the list before.
    const late = { id: 'q', seq: 4, page: page([ev(1)], { nextCursor: 'deeper' }) };
    expect(takeMore(next, late, 'deep')).toBe(next);
  });

  it('a first page without a match that ends above the rows says so', () => {
    const l = first([ev(40), ev(30)]);
    const next = takeFirst(
      l,
      { id: 'q', seq: 2, page: page([], { nextCursor: 'c', searchedTo: 60 * 60_000 }) },
      true,
    );
    expect(minutes(next)).toEqual([40, 30]);
    expect(next.fresh?.page.items).toEqual([]);
  });
});

describe('from when on the list isn’t known (code review r2)', () => {
  const searchedTo = (n: number) => ({ nextCursor: 'n', searchedTo: n * 60_000 });
  /** Nothing down to 100; a search found 30. */
  const deep = takeMore(
    takeFirst(emptyList('q'), { id: 'q', seq: 1, page: page([], searchedTo(100)) }, true, 150),
    { id: 'q', seq: 2, page: page([ev(30)], { nextCursor: 'deep' }) },
    'n',
  );

  it('a new match is put in above one that a deep search found (finding 1)', () => {
    const next = takeFirst(
      deep,
      { id: 'q', seq: 3, page: page([ev(151)], searchedTo(101)) },
      true,
      152,
    );
    expect([minutes(next), next.fresh, next.cursor]).toEqual([[151, 30], null, 'deep']);
  });

  it('a page without a match says so only when it ends after what is known (finding 2)', () => {
    const same = { id: 'q', seq: 3, page: page([], searchedTo(140)) };
    expect(takeFirst(deep, same, true, 152).fresh).toBeNull();
    const far = takeFirst(deep, { id: 'q', seq: 3, page: page([], searchedTo(160)) }, true, 200);
    expect(far.fresh?.page.items).toEqual([]);
    // Until Show, what lies between stays unknown, whatever the next pages say.
    const later = takeFirst(
      far,
      { id: 'q', seq: 4, page: page([ev(201)], searchedTo(170)) },
      true,
      205,
    );
    expect([minutes(later), later.fresh?.page.items.length]).toEqual([[30], 1]);
    const shown = showHeld(later);
    expect(
      takeFirst(shown, { id: 'q', seq: 5, page: page([], searchedTo(180)) }, true, 210).fresh,
    ).toBeNull();
  });

  it('nor is a list without a row known past it', () => {
    const none = takeFirst(
      emptyList('q'),
      { id: 'q', seq: 1, page: page([], searchedTo(100)) },
      true,
      150,
    );
    const next = { id: 'q', seq: 2, page: page([], searchedTo(160)) };
    expect(takeFirst(none, next, true, 200).fresh?.page.items).toEqual([]);
  });

  it('a full page of older events that match now leaves the rest unknown', () => {
    const l = takeFirst(emptyList('q'), { id: 'q', seq: 1, page: page([ev(9)]) }, true, 100);
    const many = page(down(90, 41), { nextCursor: 'n' });
    expect(takeFirst(l, { id: 'q', seq: 2, page: many }, true, 101).fresh).not.toBeNull();
  });

  it('leaves room for a tick that commits late and for clocks that differ', () => {
    const l = takeFirst(emptyList('q'), { id: 'q', seq: 1, page: page([ev(9)]) }, true, 100);
    const next = (n: number) => ({ id: 'q', seq: 2, page: page([ev(120)], searchedTo(n)) });
    expect(takeFirst(l, next(99.5), true, 121).fresh).not.toBeNull();
    expect(takeFirst(l, next(98), true, 121).fresh).toBeNull();
  });
});

it('an event is known by its rule, its instance and its time', () => {
  expect(
    new Set([ev(1), ev(2), ev(1, { rule: { uid: 'b', title: '', deleted: false } })].map(keyOf))
      .size,
  ).toBe(3);
});
