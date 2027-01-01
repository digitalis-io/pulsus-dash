/**
 * When a silence holds, as its forms change it (ALR-078): from now or a moment, for a time or until one, or repeating at local
 * times of a zone. What the forms and the calendar draw are its windows, made as the server makes them; the server's own are in
 * every preview.
 */
import type { SilenceRepeat, SilenceSchedule, SilenceWindow } from '../../api/silences';
import {
  DAY,
  DAY_MIN,
  dateOf,
  dayOfIso,
  daysInMonth,
  HOUR,
  isoOf,
  localOf,
  MIN,
  momentOf,
  weekdayOf,
} from './zoned';

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export type OnDay =
  | { readonly kind: 'day'; readonly date: number }
  | { readonly kind: 'last' }
  | { readonly kind: 'nth'; readonly week: number | 'last'; readonly weekday: number };

export type Unit = SilenceRepeat['unit'];

export interface Repeating {
  readonly unit: Unit;
  readonly every: number;
  /** With `week`: Monday is 0; sorted. */
  readonly weekdays: readonly number[];
  /** With `month`. */
  readonly on: OnDay;
  /** Minutes from the midnight of the day on which it starts; the end can lie on a later day. */
  readonly from: number;
  readonly to: number;
  /** The days on which it may start, the first and the last. */
  readonly first: number;
  readonly last: number;
}

export interface When {
  /** The zone whose clocks its times are of. */
  readonly zone: string;
  /** Null: now. Not used while it repeats, as `end`. */
  readonly start: number | null;
  readonly end: { readonly lasts: number } | { readonly at: number };
  readonly repeat: Repeating | null;
}

/** The longest that one time of a repeating silence lasts, and the last minute at which it ends: the seventh day's midnight. */
const MAX_TIME = 7 * DAY_MIN;
/** For how long a new repeating silence goes on, in days. */
const SERIES = 90;
/** The shortest that the forms make. */
export const SHORTEST = 15;
const MAX_WINDOWS = 400;

export const newWhen = (zone: string): When => ({
  zone,
  start: null,
  end: { lasts: HOUR },
  repeat: null,
});

/* ---- The windows ---- */

/** Whether one starts on `day`, which isn't before the first. */
function isOn(r: Repeating, day: number): boolean {
  if (r.unit === 'day') return (day - r.first) % r.every === 0;
  if (r.unit === 'week') {
    const monday = (d: number): number => d - weekdayOf(d);
    return (
      ((monday(day) - monday(r.first)) / 7) % r.every === 0 && r.weekdays.includes(weekdayOf(day))
    );
  }
  const [a, b] = [dateOf(r.first), dateOf(day)];
  if (((b.year - a.year) * 12 + b.month - a.month) % r.every !== 0) return false;
  const days = daysInMonth(day);
  if (r.on.kind === 'last') return b.date === days;
  if (r.on.kind === 'day') return b.date === Math.min(r.on.date, days);
  if (weekdayOf(day) !== r.on.weekday) return false;
  return r.on.week === 'last' ? b.date + 7 > days : Math.floor((b.date - 1) / 7) + 1 === r.on.week;
}

const windowOf = (r: Repeating, day: number, zone: string): SilenceWindow => ({
  start: momentOf(day, r.from, zone, 'start'),
  end: momentOf(day, r.to, zone, 'end'),
});

/** The day of the first time; the first day itself when it has none. */
export function firstDay(r: Repeating): number {
  for (let day = r.first; day <= r.last; day++) if (isOn(r, day)) return day;
  return r.first;
}

/** Its windows that hold at some time in [from, to), the first `max` of them. */
export function windowsIn(
  w: When,
  now: number,
  from: number,
  to: number,
  max = MAX_WINDOWS,
): SilenceWindow[] {
  const holds = (x: SilenceWindow): boolean => x.end > x.start && x.end > from && x.start < to;
  const r = w.repeat;
  if (r === null) {
    const one = { start: startOf(w, now), end: endOf(w, now) };
    return holds(one) ? [one] : [];
  }
  const out: SilenceWindow[] = [];
  const last = Math.min(r.last, localOf(to, w.zone).day + 1);
  for (let day = Math.max(r.first, localOf(from, w.zone).day - 8); day <= last; day++) {
    if (out.length >= max) break;
    if (!isOn(r, day)) continue;
    const x = windowOf(r, day, w.zone);
    if (holds(x)) out.push(x);
  }
  return out;
}

/** The start and the end of its first window. */
export function startOf(w: When, now: number): number {
  if (w.repeat === null) return w.start ?? now;
  return momentOf(firstDay(w.repeat), w.repeat.from, w.zone, 'start');
}

export function endOf(w: When, now: number): number {
  if (w.repeat !== null) return momentOf(firstDay(w.repeat), w.repeat.to, w.zone, 'end');
  return 'at' in w.end ? w.end.at : (w.start ?? now) + w.end.lasts;
}

/** The next window that isn't over, or null. */
export const nextWindow = (w: When, now: number): SilenceWindow | null =>
  windowsIn(w, now, now, now + 800 * DAY, 1)[0] ?? null;

/** The start of the time that the forms are about: of a repeating one the next that isn't over, not the first that ever was. */
export const heldStart = (w: When, now: number): number =>
  nextWindow(w, now)?.start ?? startOf(w, now);

/** A shorter time between two windows is no break: the server makes one of them. */
const JOINED = 15 * MIN;
/** The most days without a break that the server takes, and some more. */
const MAX_DAYS = 32;

/** When it ends, if it would hold from now on; else null. */
export function holdsUntil(w: When, now: number): number | null {
  const [next, ...rest] = windowsIn(w, now, now, now + MAX_DAYS * DAY);
  if (next === undefined || next.start > now) return null;
  let { end } = next;
  for (const x of rest) {
    if (x.start - end >= JOINED) break;
    end = Math.max(end, x.end);
  }
  return end;
}

/* ---- Changes ---- */

const later = (now: number, step: number): number => Math.ceil(now / step) * step;

/** The day of the month that `day` is, said in the way of `kind`. */
function onOf(kind: OnDay, day: number): OnDay {
  const { date } = dateOf(day);
  const days = daysInMonth(day);
  if (kind.kind === 'last' && date === days) return kind;
  if (kind.kind !== 'nth') return { kind: 'day', date };
  const week = Math.ceil(date / 7);
  const isLast = week > 4 || (kind.week === 'last' && date + 7 > days);
  return { kind: 'nth', week: isLast ? 'last' : week, weekday: weekdayOf(day) };
}

/** The ways to say the day of the month on which it first starts; the present one is among them. */
export function daysOfMonth(r: Repeating): OnDay[] {
  const day = firstDay(r);
  const { date } = dateOf(day);
  const isEnd = date + 7 > daysInMonth(day);
  const out: OnDay[] = [r.on.kind === 'day' ? r.on : { kind: 'day', date }];
  if (date <= 28) out.push({ kind: 'nth', week: Math.ceil(date / 7), weekday: weekdayOf(day) });
  if (isEnd) out.push({ kind: 'nth', week: 'last', weekday: weekdayOf(day) });
  if (date === daysInMonth(day)) out.push({ kind: 'last' });
  return out;
}

export const sameOnDay = (a: OnDay, b: OnDay): boolean =>
  a.kind === b.kind &&
  (a.kind !== 'nth' || (b.kind === 'nth' && (a.week === 'last') === (b.week === 'last')));

const withRepeat = (w: When, r: Repeating, change: Partial<Repeating>): When => ({
  ...w,
  repeat: { ...r, ...change },
});

/** Its first time on another day: the weekday of one that has a single one, and the day of the month, go with it. */
function onFirst(r: Repeating, day: number): Partial<Repeating> {
  const moved = day - firstDay(r);
  if (moved === 0) return {};
  return {
    first: day,
    last: Math.max(r.last, day),
    ...(r.weekdays.length === 1 ? { weekdays: [weekdayOf(day)] } : {}),
    on: onOf(r.on, day),
  };
}

/** From a moment on, as long as before. */
export function withStart(w: When, at: number, now: number): When {
  const r = w.repeat;
  if (r === null) return { ...w, start: at, end: { lasts: endOf(w, now) - startOf(w, now) } };
  const { day, min } = localOf(at, w.zone);
  return withRepeat(w, r, {
    ...onFirst(r, day),
    from: min,
    to: Math.min(min + r.to - r.from, MAX_TIME),
  });
}

/** From now on, as long as before. */
export const fromNow = (w: When, now: number): When => ({
  ...w,
  start: null,
  end: { lasts: endOf(w, now) - startOf(w, now) },
});

/** Until a moment; one that isn't after the start is on the first day after it on which it is. */
export function withEnd(w: When, at: number, now: number): When {
  const start = startOf(w, now);
  let { day } = localOf(at, w.zone);
  const { min } = localOf(at, w.zone);
  let end = at;
  const r = w.repeat;
  if (r === null) {
    while (end <= start) end = momentOf(++day, min, w.zone, 'end');
    return { ...w, end: w.start === null ? { at: end } : { lasts: end - start } };
  }
  // By the clock alone, as the server reads it: on the night of a clock change the moments can be in another order.
  let to = (day - firstDay(r)) * DAY_MIN + min;
  while (to <= r.from) to += DAY_MIN;
  return withRepeat(w, r, { to: Math.min(to, MAX_TIME) });
}

/** How often. A start of now becomes the next half hour, since a repeat has times of its own. */
export function withUnit(w: When, unit: Unit | null, now: number): When {
  if (unit === null) {
    // Its next time, or the one that holds now.
    const { start, end } = nextWindow(w, now) ?? { start: startOf(w, now), end: endOf(w, now) };
    return { ...w, repeat: null, start, end: { lasts: end - start } };
  }
  const r = w.repeat;
  if (r !== null) {
    const { day } = localOf(heldStart(w, now), w.zone);
    return withRepeat(w, r, {
      unit,
      every: 1,
      first: day,
      weekdays: unit === 'week' ? [weekdayOf(day)] : [],
      on: onOf({ kind: 'day', date: 1 }, day),
      ...fits(unit, r.from, r.to),
    });
  }
  const start = w.start ?? later(now, 30 * MIN);
  const { day, min } = localOf(start, w.zone);
  const lasts = Math.max(1, Math.round((endOf(w, now) - startOf(w, now)) / MIN));
  return {
    ...w,
    repeat: {
      unit,
      every: 1,
      weekdays: unit === 'week' ? [weekdayOf(day)] : [],
      on: { kind: 'day', date: dateOf(day).date },
      ...fits(unit, min, min + lasts),
      first: day,
      last: day + SERIES,
    },
  };
}

/** A daily time that takes the day or more would be no repeat, and none may be longer than 7 days: an hour then. */
function fits(unit: Unit, from: number, to: number): Pick<Repeating, 'from' | 'to'> {
  const isTooLong = to - from > MAX_TIME || (unit === 'day' && to - from >= DAY_MIN);
  return { from, to: isTooLong ? from + 60 : Math.min(to, MAX_TIME) };
}

export function withWeekday(w: When, weekday: number): When {
  const r = w.repeat;
  if (r === null) return w;
  const has = r.weekdays.includes(weekday);
  const weekdays = has
    ? r.weekdays.filter((d) => d !== weekday)
    : [...r.weekdays, weekday].sort((a, b) => a - b);
  // One is always left.
  return weekdays.length === 0 ? w : withRepeat(w, r, { weekdays });
}

export const withEvery = (w: When, every: number): When =>
  w.repeat === null
    ? w
    : withRepeat(w, w.repeat, { every: Math.min(366, Math.max(1, Math.round(every))) });

export const withOnDay = (w: When, on: OnDay): When =>
  w.repeat === null ? w : withRepeat(w, w.repeat, { on });

export const withLast = (w: When, last: number): When =>
  w.repeat === null ? w : withRepeat(w, w.repeat, { last: Math.max(last, firstDay(w.repeat)) });

/**
 * Moved by days and minutes, as a block in the calendar is; `start` is that of the time that was taken hold of. Of a repeating one
 * all its days move with it. It goes no further back than now, or than where it was.
 */
export function moved(
  w: When,
  days: number,
  minutes: number,
  now: number,
  start = heldStart(w, now),
): When {
  const r = w.repeat;
  const was = localOf(start, w.zone);
  const min = (r?.from ?? was.min) + minutes;
  const least = Math.min(now, start);
  let to = { day: was.day + days + Math.floor(min / DAY_MIN), min: modulo(min, DAY_MIN) };
  const at = momentOf(to.day, to.min, w.zone, 'start');
  if (r === null) return withStart(w, Math.max(least, at), now);
  if (at < least) to = localOf(least, w.zone);
  const times = { from: to.min, to: Math.min(to.min + r.to - r.from, MAX_TIME) };
  const by = to.day - was.day;
  if (by === 0) return withRepeat(w, r, times);
  const next: Repeating = {
    ...r,
    ...times,
    weekdays: r.weekdays.map((d) => modulo(d + by, 7)).sort((a, b) => a - b),
    on: onOf(r.on, to.day),
    last: Math.max(r.last, to.day),
  };
  // With "every 2 weeks" a day can move into a week between: the weeks are then counted so that this one is where it was put.
  let first = firstDay(r) + by;
  while (first < to.day && !isOn({ ...next, first }, to.day)) first++;
  return { ...w, repeat: { ...next, first } };
}

const modulo = (a: number, b: number): number => ((a % b) + b) % b;

/** Put on a moment, as by a press on a free place: of a repeating one the time that is nearest to that day, and all with it. */
export function placed(w: When, at: number, now: number): When {
  const to = localOf(at, w.zone);
  const far = 400 * DAY;
  const [near] = windowsIn(w, now, Math.max(now, at - far), at + far)
    .map((x) => ({ start: x.start, by: to.day - localOf(x.start, w.zone).day }))
    .sort((a, b) => Math.abs(a.by) - Math.abs(b.by));
  if (w.repeat === null || near === undefined) return withStart(w, at, now);
  return moved(w, near.by, to.min - w.repeat.from, now, near.start);
}

/** Its end (or its start) moved by minutes; a quarter of an hour is left at least. */
export function resized(w: When, edge: 'start' | 'end', minutes: number, now: number): When {
  const r = w.repeat;
  if (r !== null) {
    if (edge === 'end') {
      const to = Math.max(r.from + SHORTEST, Math.min(MAX_TIME, r.to + minutes));
      return withRepeat(w, r, { to });
    }
    return withRepeat(w, r, {
      from: Math.max(0, Math.min(r.to - SHORTEST, DAY_MIN - 1, r.from + minutes)),
    });
  }
  const [start, end] = [startOf(w, now), endOf(w, now)];
  if (edge === 'end') {
    return { ...w, end: { lasts: Math.max(SHORTEST * MIN, end - start + minutes * MIN) } };
  }
  const at = Math.max(now, Math.min(end - SHORTEST * MIN, start + minutes * MIN));
  return { ...w, start: at, end: { lasts: end - at } };
}

/* ---- As it is sent and read ---- */

const clock = (min: number): string =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const minutesOf = (text: string): number => {
  const [h = 0, m = 0] = text.split(':').map(Number);
  return h * 60 + m;
};

export function toSchedule(w: When): SilenceSchedule {
  const r = w.repeat;
  if (r === null) {
    if (w.start !== null) return { from: w.start, until: endOf(w, w.start) };
    if ('at' in w.end) return { until: w.end.at };
    return { minutes: Math.max(1, Math.round(w.end.lasts / MIN)) };
  }
  const { on } = r;
  return {
    repeat: {
      zone: w.zone,
      unit: r.unit,
      every: r.every,
      ...(r.unit === 'week'
        ? { weekdays: r.weekdays.flatMap((d) => WEEKDAYS[d] ?? []) }
        : r.unit === 'day'
          ? {}
          : on.kind === 'day'
            ? { monthDay: on.date }
            : on.kind === 'last'
              ? { monthDay: 'last' as const }
              : { nth: { week: on.week, weekday: WEEKDAYS[on.weekday] ?? 'mon' } }),
      start: clock(r.from),
      // A midnight is the end of the day before.
      end: clock(r.to % DAY_MIN === 0 ? DAY_MIN : r.to % DAY_MIN),
      endDay: Math.ceil(r.to / DAY_MIN) - 1,
      firstDay: isoOf(r.first),
      lastDay: isoOf(r.last),
    },
  };
}

function onOfWire(r: SilenceRepeat): OnDay {
  if (r.nth !== undefined) {
    return { kind: 'nth', week: r.nth.week, weekday: WEEKDAYS.indexOf(r.nth.weekday) };
  }
  if (r.monthDay === 'last') return { kind: 'last' };
  return { kind: 'day', date: r.monthDay ?? dateOf(dayOfIso(r.firstDay)).date };
}

/** `zone`: that of the person, for one that doesn't repeat. */
export function fromSchedule(s: SilenceSchedule, zone: string): When {
  const r = s.repeat;
  if (r === undefined) {
    const base = newWhen(zone);
    if (s.minutes !== undefined) return { ...base, end: { lasts: s.minutes * MIN } };
    if (s.until === undefined) return base;
    if (s.from === undefined) return { ...base, end: { at: s.until } };
    return { ...base, start: s.from, end: { lasts: s.until - s.from } };
  }
  const from = minutesOf(r.start);
  const to = minutesOf(r.end) + r.endDay * DAY_MIN;
  return {
    ...newWhen(r.zone),
    repeat: {
      unit: r.unit,
      every: r.every,
      weekdays: (r.weekdays ?? []).map((d) => WEEKDAYS.indexOf(d)).sort((a, b) => a - b),
      on: onOfWire(r),
      from,
      to: to < from ? to + DAY_MIN : to,
      first: dayOfIso(r.firstDay),
      last: dayOfIso(r.lastDay),
    },
  };
}

/** For a new silence made from an old one: as long, from now, when its time is over; a series goes on for as long as a new one. */
export function again(w: When, now: number): When {
  if (w.repeat === null) return startOf(w, now) > now ? w : fromNow(w, now);
  const today = localOf(now, w.zone).day;
  if (w.repeat.last >= today) return w;
  return withRepeat(w, w.repeat, { last: today + SERIES });
}

/* ---- The usual lengths ---- */

const MORNING = 8 * 60;

/** The next eight o'clock that is three hours away or more. */
export function morningAfter(ms: number, zone: string): number {
  const { day } = localOf(ms, zone);
  for (let d = day; ; d++) {
    const at = momentOf(d, MORNING, zone, 'start');
    if (at - ms >= 3 * HOUR) return at;
  }
}

export const LENGTHS = ['30m', '1h', '4h', 'morning'] as const;
export type Length = (typeof LENGTHS)[number];
const LASTS = { '30m': 30 * MIN, '1h': HOUR, '4h': 4 * HOUR } as const;

/** The end that a length gives to a start. */
export const lengthEnd = (l: Length, start: number, zone: string): number =>
  l === 'morning' ? morningAfter(start, zone) : start + LASTS[l];

/** What a length counts from: the start, or now when a single one has begun. */
const countsFrom = (w: When, now: number): number =>
  w.repeat === null ? Math.max(startOf(w, now), now) : startOf(w, now);

export function withLength(w: When, l: Length, now: number): When {
  if (w.repeat !== null || w.start !== null || l === 'morning') {
    return withEnd(w, lengthEnd(l, countsFrom(w, now), w.zone), now);
  }
  return { ...w, end: { lasts: LASTS[l] } };
}

/** The length that it has now, if it is one of them. */
export function lengthOf(w: When, now: number): Length | null {
  if (w.start === null && w.repeat === null && 'lasts' in w.end) {
    const { lasts } = w.end;
    return LENGTHS.find((l) => l !== 'morning' && LASTS[l] === lasts) ?? null;
  }
  const [start, end] = [countsFrom(w, now), endOf(w, now)];
  return LENGTHS.find((l) => Math.abs(lengthEnd(l, start, w.zone) - end) < MIN) ?? null;
}
