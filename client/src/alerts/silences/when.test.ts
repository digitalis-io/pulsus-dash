/** `unit:silence-when` (ALR-078): the windows that the forms draw are the server's (the cases of `silences/schedule_test.go`), and a schedule comes back as it was read. */
import { describe, expect, it } from 'vitest';
import type { SilenceRepeat, SilenceSchedule } from '../../api/silences';
import {
  again,
  daysOfMonth,
  endOf,
  fromNow,
  fromSchedule,
  lengthOf,
  morningAfter,
  moved,
  newWhen,
  nextWindow,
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
