/** `unit:silence-when` (ALR-078): the windows that the forms draw are the server's (the cases of `silences/schedule_test.go`), and a schedule comes back as it was read. */
import { describe, expect, it } from 'vitest';
import type { SilenceRepeat, SilenceSchedule } from '../../api/silences';
import {
  again,
  daysOfMonth,
  endOf,
  fromNow,
  fromSchedule,
  holdsUntil,
  lengthOf,
  morningAfter,
  moved,
  newWhen,
  nextWindow,
  placed,
  resized,
  startOf,
  toSchedule,
  windowsIn,
  withEnd,
  withEvery,
  withLast,
  withLength,
  withOnDay,
  withStart,
  withUnit,
  withWeekday,
  type When,
} from './when';
import { DAY, dayOfIso, HOUR, MIN } from './zoned';

const at = (s: string): number => Date.parse(`${s.replace(' ', 'T')}:00Z`);
const text = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const repeat = (r: Partial<SilenceRepeat>): SilenceSchedule => ({
  repeat: {
    zone: 'UTC',
    unit: 'day',
    every: 1,
    start: '10:00',
    end: '11:00',
    endDay: 0,
    firstDay: '2027-01-01',
    lastDay: '2027-01-31',
    ...r,
  },
});
const shown = (s: SilenceSchedule, from = at('2011-01-01 00:00')): string[] =>
  windowsIn(fromSchedule(s, 'UTC'), from, from, from + 9000 * DAY).map(
    (w) => `${text(w.start)} to ${text(w.end)}`,
  );
const days = (r: Partial<SilenceRepeat>): string[] => shown(repeat(r)).map((x) => x.slice(5, 10));

describe('windows', () => {
  it.each([
    ['Europe/London', '2026-03-29', '01:00', '03:30', '2026-03-29 01:00 to 2026-03-29 02:30'],
    ['Europe/London', '2026-10-25', '01:00', '03:30', '2026-10-25 00:00 to 2026-10-25 03:30'],
    ['America/New_York', '2026-03-08', '01:00', '03:30', '2026-03-08 06:00 to 2026-03-08 07:30'],
    ['America/New_York', '2026-11-01', '01:00', '03:30', '2026-11-01 05:00 to 2026-11-01 08:30'],
    ['Australia/Sydney', '2026-04-05', '01:00', '03:30', '2026-04-04 14:00 to 2026-04-04 17:30'],
    ['Australia/Sydney', '2026-10-04', '01:00', '03:30', '2026-10-03 15:00 to 2026-10-03 16:30'],
    ['Asia/Tokyo', '2026-03-29', '01:00', '03:30', '2026-03-28 16:00 to 2026-03-28 18:30'],
    ['Australia/Lord_Howe', '2026-10-04', '02:10', '04:00', '2026-10-03 15:30 to 2026-10-03 17:00'],
    ['Europe/London', '2026-03-29', '00:30', '01:30', '2026-03-29 00:30 to 2026-03-29 01:00'],
    ['Europe/London', '2026-03-29', '01:30', '03:00', '2026-03-29 01:00 to 2026-03-29 02:00'],
    ['Europe/London', '2026-10-25', '00:30', '01:30', '2026-10-24 23:30 to 2026-10-25 01:30'],
    ['Europe/London', '2026-10-25', '01:15', '01:45', '2026-10-25 00:15 to 2026-10-25 01:45'],
    ['Europe/London', '2026-03-29', '00:00', '24:00', '2026-03-29 00:00 to 2026-03-29 23:00'],
    ['Europe/London', '2026-10-25', '00:00', '24:00', '2026-10-24 23:00 to 2026-10-26 00:00'],
  ])('%s %s %s to %s', (zone, day, start, end, want) => {
    expect(shown(repeat({ zone, firstDay: day, lastDay: day, start, end }))).toEqual([want]);
  });

  it('leaves out one with both ends in the hour that is left out, and a day that a zone never had', () => {
    const r = { zone: 'Europe/London', firstDay: '2026-03-28', lastDay: '2026-03-30' };
    expect(shown(repeat({ ...r, start: '01:15', end: '01:45' }))).toEqual([
      '2026-03-28 01:15 to 2026-03-28 01:45',
      '2026-03-30 00:15 to 2026-03-30 00:45',
    ]);
    const samoa = { zone: 'Pacific/Apia', firstDay: '2011-12-29', lastDay: '2011-12-31' };
    expect(shown(repeat(samoa))).toEqual([
      '2011-12-29 20:00 to 2011-12-29 21:00',
      '2011-12-30 20:00 to 2011-12-30 21:00',
    ]);
  });

  it('counts days, weeks and months as the server does', () => {
    const month = { unit: 'month' as const, firstDay: '2027-01-31', lastDay: '2027-06-30' };
    expect(days({ ...month, monthDay: 31 })).toEqual([
      '01-31',
      '02-28',
      '03-31',
      '04-30',
      '05-31',
      '06-30',
    ]);
    expect(
      days({ ...month, firstDay: '2028-02-01', lastDay: '2028-04-30', monthDay: 'last' }),
    ).toEqual(['02-29', '03-31', '04-30']);
    expect(
      days({ ...month, firstDay: '2027-01-15', lastDay: '2027-07-31', every: 2, monthDay: 1 }),
    ).toEqual(['03-01', '05-01', '07-01']);
    expect(
      days({
        ...month,
        firstDay: '2027-01-01',
        lastDay: '2027-04-30',
        nth: { week: 2, weekday: 'sun' },
      }),
    ).toEqual(['01-10', '02-14', '03-14', '04-11']);
    expect(
      days({
        ...month,
        firstDay: '2027-01-01',
        lastDay: '2027-05-31',
        nth: { week: 'last', weekday: 'fri' },
      }),
    ).toEqual(['01-29', '02-26', '03-26', '04-30', '05-28']);
    expect(days({ firstDay: '2027-02-26', lastDay: '2027-03-07', every: 3 })).toEqual([
      '02-26',
      '03-01',
      '03-04',
      '03-07',
    ]);
    const week = { unit: 'week' as const, every: 2, firstDay: '2027-01-06', lastDay: '2027-02-05' };
    expect(days({ ...week, weekdays: ['fri', 'mon'] })).toEqual([
      '01-08',
      '01-18',
      '01-22',
      '02-01',
      '02-05',
    ]);
  });
});

const NOW = at('2026-12-31 07:10');
const START = newWhen('Asia/Tokyo');
const local = (w: When): string => shownOf(w)[0] ?? '';
const shownOf = (w: When): string[] =>
  windowsIn(w, NOW, NOW - 40 * DAY, NOW + 400 * DAY).map(
    (x) => `${text(x.start + 9 * HOUR)} to ${text(x.end + 9 * HOUR)}`,
  );

describe('as it is sent', () => {
  it.each<[string, SilenceSchedule]>([
    ['minutes', { minutes: 90 }],
    ['until', { until: NOW + DAY }],
    ['from and until', { from: NOW + HOUR, until: NOW + DAY }],
    ['every day', repeat({})],
    [
      'whole days',
      repeat({
        start: '00:00',
        end: '24:00',
        endDay: 6,
        unit: 'week',
        every: 2,
        weekdays: ['mon'],
      }),
    ],
    [
      'over midnight',
      repeat({ start: '22:00', end: '02:00', endDay: 1, unit: 'week', weekdays: ['mon', 'sat'] }),
    ],
    ['day 31', repeat({ unit: 'month', monthDay: 31, zone: 'Europe/London' })],
    ['the last day', repeat({ unit: 'month', monthDay: 'last', every: 3 })],
    ['the second Tuesday', repeat({ unit: 'month', nth: { week: 2, weekday: 'tue' } })],
  ])('%s comes back as it was', (_, s) => {
    expect(toSchedule(fromSchedule(s, 'Asia/Tokyo'))).toEqual(s);
  });

  it('says that an end before the start is on the next day', () => {
    const s = toSchedule(fromSchedule(repeat({ start: '22:00', end: '02:00' }), 'UTC'));
    expect(s.repeat).toMatchObject({ start: '22:00', end: '02:00', endDay: 1 });
  });

  it('starts now for an hour, by the clock of the server', () => {
    expect(toSchedule(START)).toEqual({ minutes: 60 });
    expect(toSchedule(withLength(START, '30m', NOW))).toEqual({ minutes: 30 });
    // 08:00 in Tokyo.
    expect(toSchedule(withLength(START, 'morning', NOW))).toEqual({
      until: at('2026-12-31 23:00'),
    });
  });
});

describe('changes', () => {
  it('morning is the next eight o’clock that is three hours away', () => {
    expect(text(morningAfter(at('2026-12-31 20:00'), 'Asia/Tokyo'))).toBe('2026-12-31 23:00');
    expect(text(morningAfter(at('2026-12-31 20:01'), 'Asia/Tokyo'))).toBe('2027-01-01 23:00');
  });

  it('a start keeps the length, and an end that isn’t after it is on the next day', () => {
    const later = withStart(START, NOW + DAY, NOW);
    expect(local(later)).toBe('2027-01-01 16:10 to 2027-01-01 17:10');
    expect(local(withEnd(later, NOW + 22 * HOUR, NOW))).toBe(
      '2027-01-01 16:10 to 2027-01-02 14:10',
    );
    expect(toSchedule(fromNow(later, NOW))).toEqual({ minutes: 60 });
    expect(lengthOf(later, NOW)).toBe('1h');
  });

  it('repeats from the next half hour, on that weekday, for 90 days', () => {
    const w = withUnit(START, 'week', NOW);
    expect(toSchedule(w).repeat).toEqual({
      zone: 'Asia/Tokyo',
      unit: 'week',
      every: 1,
      weekdays: ['thu'],
      start: '16:30',
      end: '17:30',
      endDay: 0,
      firstDay: '2026-12-31',
      lastDay: '2027-03-31',
    });
    const more = withWeekday(withWeekday(w, 5), 3);
    expect(toSchedule(more).repeat?.weekdays).toEqual(['sat']);
    // One weekday is always left.
    expect(withWeekday(more, 5)).toBe(more);
    expect(local(more)).toBe('2027-01-02 16:30 to 2027-01-02 17:30');
    expect(toSchedule(withUnit(more, null, NOW))).toEqual({
      from: at('2027-01-02 07:30'),
      until: at('2027-01-02 08:30'),
    });
  });

  it('a daily one that would never end becomes an hour', () => {
    const w = withUnit({ ...START, end: { lasts: 2 * DAY } }, 'day', NOW);
    expect(local(w)).toBe('2026-12-31 16:30 to 2026-12-31 17:30');
  });

  it('moves with its weekdays, and never before now', () => {
    const w = withWeekday(withUnit(START, 'week', NOW), 5);
    const next = moved(w, 1, 90, NOW);
    expect(toSchedule(next).repeat).toMatchObject({
      weekdays: ['fri', 'sun'],
      start: '18:00',
      end: '19:00',
      firstDay: '2027-01-01',
    });
    expect(startOf(moved(withStart(START, NOW + HOUR, NOW), -3, 0, NOW), NOW)).toBe(NOW);
    const long = resized(w, 'end', 45, NOW);
    expect(toSchedule(long).repeat).toMatchObject({ start: '16:30', end: '18:15' });
    expect(endOf(resized(START, 'end', -600, NOW), NOW) - NOW).toBe(15 * MIN);
  });

  const since = (r: Partial<SilenceRepeat>): When =>
    fromSchedule(
      repeat({ firstDay: '2026-11-01', lastDay: '2027-03-31', start: '02:00', end: '04:00', ...r }),
      'UTC',
    );
  const nextOf = (w: When): string => {
    const x = nextWindow(w, NOW);
    return x === null ? '' : `${text(x.start)} to ${text(x.end)}`;
  };
  const saturdays = since({ unit: 'week', weekdays: ['sat'] });

  it('one that has run for weeks moves from its next time, not from its first', () => {
    expect(nextOf(saturdays)).toBe('2027-01-02 02:00 to 2027-01-02 04:00');
    const sunday = moved(saturdays, 1, 0, NOW);
    expect(nextOf(sunday)).toBe('2027-01-03 02:00 to 2027-01-03 04:00');
    expect(toSchedule(sunday).repeat?.weekdays).toEqual(['sun']);
    expect(nextOf(moved(saturdays, 0, 15, NOW))).toBe('2027-01-02 02:15 to 2027-01-02 04:15');
    // Over midnight to the day before.
    expect(nextOf(moved(saturdays, 0, -180, NOW))).toBe('2027-01-01 23:00 to 2027-01-02 01:00');
    // A later time that is taken hold of goes where it is put.
    const third = moved(saturdays, -2, 0, NOW, at('2027-01-16 02:00'));
    expect(shownOf(third)).toContain('2027-01-14 11:00 to 2027-01-14 13:00');
    // Its next time never goes before now.
    expect(nextOf(moved(saturdays, -4, 0, NOW))).toBe('2026-12-31 07:10 to 2026-12-31 09:10');
    // One that holds now isn't moved to now by a step ahead.
    const daily = since({ start: '06:00', end: '09:00' });
    expect(nextOf(moved(daily, 0, 15, NOW))).toBe('2026-12-31 06:15 to 2026-12-31 09:15');
  });

  it('every second week it stays in its own weeks', () => {
    const second = since({ unit: 'week', every: 2, weekdays: ['mon', 'sat'] });
    expect(nextOf(second)).toBe('2027-01-04 02:00 to 2027-01-04 04:00');
    const w = moved(second, 1, 0, NOW, at('2027-01-09 02:00'));
    expect(windowsIn(w, NOW, NOW, NOW + 20 * DAY).map((x) => text(x.start))).toEqual([
      '2027-01-05 02:00',
      '2027-01-10 02:00',
      '2027-01-19 02:00',
    ]);
    // Over the end of its week: the one that was moved is where it was put.
    const over = moved(second, 2, 0, NOW, at('2027-01-09 02:00'));
    expect(
      windowsIn(over, NOW, NOW, NOW + 20 * DAY).map((x) => text(x.start).slice(0, 10)),
    ).toContain('2027-01-11');
  });

  it('an end in the hour that comes twice is the next day’s when its clock time isn’t after the start', () => {
    const w = fromSchedule(
      repeat({
        zone: 'Europe/London',
        firstDay: '2026-10-25',
        lastDay: '2026-11-30',
        start: '01:45',
        end: '03:00',
      }),
      'UTC',
    );
    const now = at('2026-10-20 12:00');
    // The second 01:30 of that night, after the first 01:45.
    const r = toSchedule(withEnd(w, at('2026-10-25 01:30'), now)).repeat;
    expect(r).toMatchObject({ start: '01:45', end: '01:30', endDay: 1 });
  });

  it('that no longer repeats, or repeats otherwise, goes on from its next time', () => {
    expect(toSchedule(withUnit(saturdays, null, NOW))).toEqual({
      from: at('2027-01-02 02:00'),
      until: at('2027-01-02 04:00'),
    });
    expect(nextOf(withUnit(saturdays, 'month', NOW))).toBe('2027-01-02 02:00 to 2027-01-02 04:00');
  });

  it('put on a free day all its days move with the nearest one, and none is lost', () => {
    const w = since({
      unit: 'week',
      weekdays: ['mon', 'wed', 'fri'],
      firstDay: '2027-01-01',
    });
    const tuesday = placed(w, at('2027-01-05 10:00'), NOW);
    expect(windowsIn(tuesday, NOW, NOW, NOW + 8 * DAY).map((x) => text(x.start))).toEqual([
      '2027-01-02 10:00',
      '2027-01-05 10:00',
      '2027-01-07 10:00',
    ]);
    // On one of its days the time alone changes.
    const monday = placed(w, at('2027-01-04 10:00'), NOW);
    expect(windowsIn(monday, NOW, NOW, NOW + 7 * DAY).map((x) => text(x.start))).toEqual([
      '2027-01-01 10:00',
      '2027-01-04 10:00',
      '2027-01-06 10:00',
    ]);
    const once = withStart(START, NOW + HOUR, NOW);
    expect(startOf(placed(once, NOW + DAY, NOW), NOW)).toBe(NOW + DAY);
  });

  it('a length of one that has begun counts from now', () => {
    const begun = fromSchedule({ from: NOW - 3 * HOUR, until: NOW + 5 * MIN }, 'UTC');
    const hour = withLength(begun, '1h', NOW);
    expect(toSchedule(hour)).toEqual({ from: NOW - 3 * HOUR, until: NOW + HOUR });
    expect(lengthOf(hour, NOW)).toBe('1h');
    expect(lengthOf(begun, NOW)).toBeNull();
  });

  it('no time of a repeating one goes on past the seventh day', () => {
    const w = since({ unit: 'week', weekdays: ['mon'], start: '10:00', end: '11:00' });
    const ends = [
      resized(w, 'end', 9 * 1440, NOW),
      withEnd(w, endOf(w, NOW) + 9 * DAY, NOW),
      moved(
        since({ unit: 'week', weekdays: ['mon'], start: '01:00', end: '24:00', endDay: 6 }),
        0,
        120,
        NOW,
      ),
      withUnit({ ...START, end: { lasts: 7 * DAY } }, 'week', NOW),
    ].map((x) => toSchedule(x).repeat);
    for (const r of ends) expect(r?.endDay).toBeLessThanOrEqual(6);
    expect(ends[0]).toMatchObject({ start: '10:00', end: '24:00', endDay: 6 });
  });

  it('says the day of a month in every way that is true of it', () => {
    const w = withUnit(withStart(START, at('2027-01-31 01:00'), NOW), 'month', NOW);
    if (w.repeat === null) throw new Error('no repeat');
    expect(daysOfMonth(w.repeat)).toEqual([
      { kind: 'day', date: 31 },
      { kind: 'nth', week: 'last', weekday: 6 },
      { kind: 'last' },
    ]);
    const last = withOnDay(w, { kind: 'nth', week: 'last', weekday: 6 });
    // Another day is said in the same way where that is true of it.
    const moved3 = withStart(last, at('2027-01-05 01:00'), NOW);
    expect(moved3.repeat?.on).toEqual({ kind: 'nth', week: 1, weekday: 1 });
  });

  it('bounds how often, and ends no earlier than it starts', () => {
    const w = withUnit(START, 'day', NOW);
    expect(withEvery(w, 0).repeat?.every).toBe(1);
    expect(withLast(w, dayOfIso('2020-01-01')).repeat?.last).toBe(dayOfIso('2026-12-31'));
  });

  it('made again, an old one starts now, and an old series goes on', () => {
    const old = fromSchedule({ from: NOW - 5 * HOUR, until: NOW - 3 * HOUR }, 'UTC');
    expect(toSchedule(again(old, NOW))).toEqual({ minutes: 120 });
    const ahead = fromSchedule({ from: NOW + HOUR, until: NOW + 2 * HOUR }, 'UTC');
    expect(again(ahead, NOW)).toBe(ahead);
    const series = fromSchedule(repeat({ firstDay: '2026-01-01', lastDay: '2026-02-01' }), 'UTC');
    expect(nextWindow(series, NOW)).toBeNull();
    expect(nextWindow(again(series, NOW), NOW)?.start).toBe(at('2026-12-31 10:00'));
  });
});

describe('until when it holds from now on', () => {
  const until = (r: Partial<SilenceRepeat>, now: string): string | null => {
    const ms = holdsUntil(fromSchedule(repeat(r), 'UTC'), at(now));
    return ms === null ? null : text(ms);
  };
  const whole = { start: '00:00', end: '24:00' };

  it('goes on over times that follow within a quarter of an hour, which the server joins', () => {
    const week = { ...whole, unit: 'week' as const, weekdays: ['thu', 'fri', 'sat'] as const };
    expect(until({ ...week, weekdays: [...week.weekdays] }, '2027-01-07 12:00')).toBe(
      '2027-01-10 00:00',
    );
    expect(until(whole, '2027-01-20 12:00')).toBe('2027-02-01 00:00');
    expect(until({ start: '10:00', end: '09:46' }, '2027-01-30 12:00')).toBe('2027-02-01 09:46');
  });

  it('ends where a quarter of an hour or more is left', () => {
    expect(until({}, '2027-01-07 10:30')).toBe('2027-01-07 11:00');
    expect(until({ start: '10:00', end: '09:45' }, '2027-01-07 12:00')).toBe('2027-01-08 09:45');
    expect(until({}, '2027-01-07 11:30')).toBeNull();
    // It begins later, though soon.
    expect(until({}, '2027-01-07 09:50')).toBeNull();
  });
});
