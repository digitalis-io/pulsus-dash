/** Times of silences in words, in a zone: "tomorrow", "02:00 Sat 2 Jan", "42 min", "Every Saturday". */
import type { SilenceWindow } from '../../api/silences';
import { formatHourMinute } from '../../i18n/format';
import { tn, ts, type SilenceMessageId } from './t';
import type { OnDay, Repeating } from './when';
import { DAY, DAY_MIN, dateOf, HOUR, localOf, MIN } from './zoned';

const LONG = [0, 1, 2, 3, 4, 5, 6].map((d) => `day.${String(d)}` as SilenceMessageId);
export const weekdayName = (d: number): string => ts(LONG[d] ?? 'day.0');
/** `Sat`. */
export const weekdayShort = (d: number): string => weekdayName(d).slice(0, 3);
export const monthName = (m: number): string => ts(`month.${String(m)}` as SilenceMessageId);

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** `2 Jan`; with the year when it isn't that of `now`. */
export function dateText(day: number, today: number): string {
  const [d, n] = [dateOf(day), dateOf(today)];
  const text = `${String(d.date)} ${monthName(d.month)}`;
  // Within half a year nobody takes it for another one.
  return d.year === n.year || Math.abs(day - today) < 180 ? text : `${text} ${String(d.year)}`;
}

/** `today`, `tomorrow`, `Sat 2 Jan`. */
export function dayText(ms: number, now: number, zone: string): string {
  const [day, today] = [localOf(ms, zone).day, localOf(now, zone).day];
  if (day === today) return ts('today');
  if (day === today + 1) return ts('tomorrow');
  if (day === today - 1) return ts('yesterday');
  return `${weekdayShort((((day + 3) % 7) + 7) % 7)} ${dateText(day, today)}`;
}
export const dayTextCap = (ms: number, now: number, zone: string): string =>
  cap(dayText(ms, now, zone));

/** `17:42`, or `08:00 tomorrow`. */
export function momentText(ms: number, now: number, zone: string): string {
  const time = formatHourMinute(ms, zone);
  return localOf(ms, zone).day === localOf(now, zone).day
    ? time
    : ts('moment', { time, day: dayText(ms, now, zone) });
}

/** The end of a window, which has its day only when it is long or ends on a later day than the next. */
function endText(w: SilenceWindow, now: number, zone: string): string {
  const days = localOf(w.end, zone).day - localOf(w.start, zone).day;
  const time = formatHourMinute(w.end, zone);
  return days === 0 || (days === 1 && w.end - w.start < DAY)
    ? time
    : ts('moment', { time, day: dayText(w.end, now, zone) });
}

/** `09:00 to 12:00`. */
export const timesText = (w: SilenceWindow, now: number, zone: string): string =>
  ts('times', { from: formatHourMinute(w.start, zone), to: endText(w, now, zone) });

/** The times of a repeating one as they were said, whatever became of a single one: `22:00 to 02:00`. */
export function repeatTimes(r: Repeating): string {
  const clock = (min: number): string =>
    `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  const [from, to] = [clock(r.from), clock(r.to % DAY_MIN)];
  return r.to - r.from < DAY_MIN
    ? ts('times', { from, to })
    : tn('times.later', Math.floor(r.to / DAY_MIN), { from, to });
}

/** `Tomorrow 09:00 to 12:00`. */
export const windowText = (w: SilenceWindow, now: number, zone: string): string =>
  `${dayTextCap(w.start, now, zone)} ${timesText(w, now, zone)}`;

/** `8 min`, `1 h 30`, `2 d 4 h`; never less than a minute. */
export function longText(ms: number): string {
  const min = Math.max(1, Math.round(ms / MIN));
  if (min < 100 && min % 60 !== 0) return ts('long.min', { n: min });
  const half = Math.round((ms / HOUR) * 2);
  if (half < 72) {
    const h = Math.floor(half / 2);
    return half % 2 === 1 ? ts('long.half', { n: h }) : ts('long.hours', { n: h });
  }
  // A day within minutes of its end is a day.
  const d = Math.floor(ms / DAY + 0.02);
  const h = Math.round((ms - d * DAY) / HOUR);
  return h > 0 && d < 4 ? ts('long.daysHours', { n: d, h }) : ts('long.days', { n: d });
}

const ORDINAL: Readonly<Record<number, SilenceMessageId>> = {
  1: 'nth.1',
  2: 'nth.2',
  3: 'nth.3',
  4: 'nth.4',
};

/** `day 15`, `last day`, `1st Sunday`. */
export function onDayText(on: OnDay): string {
  if (on.kind === 'last') return ts('on.last');
  if (on.kind === 'day') return ts('on.day', { n: on.date });
  const nth = ts(on.week === 'last' ? 'nth.last' : (ORDINAL[on.week] ?? 'nth.last'));
  return `${nth} ${weekdayName(on.weekday)}`;
}

/** `Every day`, `Every Saturday`, `Every 2 weeks on Mon, Fri`, `Every month, 1st Sunday`. */
export function everyText(r: Repeating): string {
  if (r.unit === 'day') return r.every === 1 ? ts('every.day') : ts('every.days', { n: r.every });
  if (r.unit === 'month') {
    const on = onDayText(r.on);
    return r.every === 1 ? ts('every.month', { on }) : ts('every.months', { n: r.every, on });
  }
  const short = r.weekdays.map(weekdayShort).join(', ');
  if (r.every > 1) return ts('every.weeks', { n: r.every, days: short });
  if (r.weekdays.length === 7) return ts('every.day');
  return ts('every.week', {
    days: r.weekdays.length > 2 ? short : r.weekdays.map(weekdayName).join(', '),
  });
}

/** `Tokyo time`, `UTC`: a zone by its city. */
export function zoneText(zone: string): string {
  const city = zone.split('/').at(-1)?.replaceAll('_', ' ') ?? zone;
  return zone.includes('/') ? ts('zone', { city }) : zone;
}
